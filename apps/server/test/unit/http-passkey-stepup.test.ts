import { createHash, randomBytes } from "node:crypto";
import { OAuthRequestView } from "@soundbucket/api";
import { afterEach, describe, expect, it } from "vitest";
import {
  type CallOptions,
  type HttpEnv,
  type HttpEnvOptions,
  makeHttpEnv,
  PASSWORD,
  PUBLIC_URL,
} from "../helpers/http-env.js";
import { SoftAuthenticator } from "../helpers/soft-authenticator.js";

let e: HttpEnv;
afterEach(async () => {
  await e?.cleanup();
});

const setup = (o: HttpEnvOptions = {}) => {
  e = makeHttpEnv(o);
  return e;
};

interface Person {
  id: string;
  username: string;
  auth: CallOptions;
  authn: SoftAuthenticator;
  secret?: string;
}

/** A signed-in user with one passkey (and TOTP when `totp`). */
async function person(name: string, o: { admin?: boolean; totp?: boolean } = {}): Promise<Person> {
  const a = await e.addUser(name, { admin: o.admin });
  const auth: CallOptions = { cookie: (await e.login(a)).cookie };
  let secret: string | undefined;
  let proof: Record<string, unknown> = { currentPassword: PASSWORD };
  if (o.totp) {
    secret = (await e.enrolTotp(auth)).secret;
    proof = e.stepUp(secret);
  }
  const authn = new SoftAuthenticator({ origin: PUBLIC_URL });
  const opts = (await e.api.post("/api/me/passkeys/options", proof, auth)).json();
  const reg = await e.api.post(
    "/api/me/passkeys",
    { ceremony: opts.ceremony, response: authn.register(opts.publicKey) },
    auth,
  );
  expect(reg.statusCode).toBe(201);
  return { id: a.id, username: name, auth, authn, secret };
}

/** A fresh passkey proof from `p`'s session (signed by `signer`, default `p` itself). */
async function proof(
  p: Person,
  o: { signer?: SoftAuthenticator; uv?: boolean; auth?: CallOptions } = {},
) {
  const res = await e.api.post("/api/me/passkeys/step-up", {}, o.auth ?? p.auth);
  expect(res.statusCode).toBe(200);
  const { ceremony, publicKey } = res.json();
  expect(publicKey.userVerification).toBe("required");
  return {
    ceremony,
    response: (o.signer ?? p.authn).authenticate(publicKey, { uv: o.uv }),
  };
}

const audits = (action: string) =>
  (
    e.opened.sqlite
      .prepare("SELECT details_json d FROM audit_events WHERE action = ? ORDER BY id")
      .all(action) as { d: string | null }[]
  ).map((r) => (r.d ? JSON.parse(r.d) : null));

describe("passkey step-up for admin actions", () => {
  it("replaces password and TOTP code for a password-reset link", async () => {
    setup();
    const root = await person("root", { admin: true, totp: true });
    const bob = await e.addUser("bob");
    const required = await e.api.post(`/api/admin/users/${bob.id}/password-reset`, {}, root.auth);
    expect(required.json().error).toMatchObject({
      code: "step_up_required",
      factors: ["password", "totp", "passkey"],
    });
    const res = await e.api.post(
      `/api/admin/users/${bob.id}/password-reset`,
      { passkey: await proof(root) },
      root.auth,
    );
    expect(res.statusCode).toBe(200);
    expect(res.json().url).toMatch(/\/reset\//);
    expect(audits("stepup.ok").at(-1)).toEqual({
      purpose: "admin.password_reset",
      factor: "passkey",
    });
  });

  it("works for the TOTP reset, an admin invite and promoting an admin", async () => {
    setup();
    const root = await person("root", { admin: true, totp: true });
    const bob = await e.addUser("bob");
    const totp = await e.api.post(
      `/api/admin/users/${bob.id}/totp-reset`,
      { passkey: await proof(root) },
      root.auth,
    );
    expect(totp.statusCode).toBe(200);
    const invite = await e.api.post(
      "/api/admin/invites",
      { makeAdmin: true, passkey: await proof(root) },
      root.auth,
    );
    expect(invite.statusCode).toBe(201);
    const promote = await e.api.patch(
      `/api/admin/users/${bob.id}`,
      { isAdmin: true, passkey: await proof(root) },
      root.auth,
    );
    expect(promote.statusCode).toBe(200);
    expect(promote.json().user.isAdmin).toBe(true);
  });

  it("refuses a reused proof, another session's ceremony, someone else's passkey and no UV", async () => {
    setup();
    const root = await person("root", { admin: true, totp: true });
    const other = await person("other", { admin: true, totp: true });
    const bob = await e.addUser("bob");
    const url = `/api/admin/users/${bob.id}/totp-reset`;
    const expectInvalid = async (body: unknown, auth = root.auth) => {
      const res = await e.api.post(url, body, auth);
      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe("invalid_passkey");
    };

    const once = await proof(root);
    expect((await e.api.post(url, { passkey: once }, root.auth)).statusCode).toBe(200);
    await expectInvalid({ passkey: once });

    // My ceremony, sent from another user's session.
    await expectInvalid({ passkey: await proof(root) }, other.auth);

    // Signed by someone else's passkey for my ceremony.
    await expectInvalid({ passkey: await proof(root, { signer: other.authn }) });
    // No user verification.
    await expectInvalid({ passkey: await proof(root, { uv: false }) });
    // A sign-in ceremony is not a step-up ceremony.
    const login = (await e.api.post("/api/auth/passkey/options", {})).json();
    await expectInvalid({
      passkey: { ceremony: login.ceremony, response: root.authn.authenticate(login.publicKey) },
    });
    const fails = audits("stepup.fail").map((d) => [d.factor, d.reason]);
    expect(fails).toContainEqual(["passkey", "ceremony"]);
    expect(fails).toContainEqual(["passkey", "unknown_credential"]);
    expect(fails).toContainEqual(["passkey", "bad_signature"]);
  });

  it("binds the ceremony to the session that asked for it", async () => {
    setup({ auth: { requireTotp: "none" } });
    const root = await person("root", { admin: true });
    const second: CallOptions = {
      cookie: (await e.login({ username: "root", password: PASSWORD })).cookie,
    };
    const bob = await e.addUser("bob");
    const res = await e.api.post(
      `/api/admin/users/${bob.id}/password-reset`,
      { passkey: await proof(root) },
      second,
    );
    expect(res.json().error.code).toBe("invalid_passkey");
  });

  it("counts failed proofs against the same limit as wrong passwords", async () => {
    setup({ auth: { requireTotp: "none" } });
    const root = await person("root", { admin: true });
    const bob = await e.addUser("bob");
    const url = `/api/admin/users/${bob.id}/password-reset`;
    const codes: number[] = [];
    for (let i = 0; i < 11; i++) {
      codes.push(
        (await e.api.post(url, { passkey: await proof(root, { uv: false }) }, root.auth))
          .statusCode,
      );
    }
    expect(codes.slice(0, 10)).toEqual(Array(10).fill(403));
    expect(codes[10]).toBe(429);
    // ...and the password is refused too now.
    const pw = await e.api.post(url, { currentPassword: PASSWORD }, root.auth);
    expect(pw.statusCode).toBe(429);
  });

  it("keeps password step-up working as before", async () => {
    setup({ auth: { requireTotp: "none" } });
    const root = await person("root", { admin: true });
    const bob = await e.addUser("bob");
    const res = await e.api.post(
      `/api/admin/users/${bob.id}/password-reset`,
      { currentPassword: PASSWORD },
      root.auth,
    );
    expect(res.statusCode).toBe(200);
    expect(audits("stepup.ok").at(-1)).toEqual({ purpose: "admin.password_reset" });
  });

  it("answers 409 no_passkeys for step-up options without a passkey", async () => {
    setup({ auth: { requireTotp: "none" } });
    const a = await e.addUser("nopk");
    const { cookie } = await e.login(a);
    const res = await e.api.post("/api/me/passkeys/step-up", {}, { cookie });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe("no_passkeys");
  });

  it("registers a second passkey with the first one as the proof", async () => {
    setup({ auth: { requireTotp: "none" } });
    const p = await person("alice");
    const opts = await e.api.post("/api/me/passkeys/options", { passkey: await proof(p) }, p.auth);
    expect(opts.statusCode).toBe(200);
  });
});

describe("passkey step-up for the account routes", () => {
  it("changes the password with a passkey instead of the current one (D5)", async () => {
    setup();
    const p = await person("alice", { totp: true });
    const weak = await e.api.post(
      "/api/me/password",
      { newPassword: "alice", passkey: await proof(p) },
      p.auth,
    );
    expect(weak.json().error.code).toBe("invalid_password");
    const res = await e.api.post(
      "/api/me/password",
      { newPassword: "a brand new passphrase", passkey: await proof(p) },
      p.auth,
    );
    expect(res.statusCode).toBe(200);
    expect(
      (
        await e.api.post("/api/auth/login", {
          username: "alice",
          password: "a brand new passphrase",
        })
      ).statusCode,
    ).toBe(200);
    // Nothing sent: the factors say what is accepted.
    const none = await e.api.post("/api/me/password", { newPassword: "another one here" }, p.auth);
    expect(none.json().error).toMatchObject({
      code: "step_up_required",
      factors: ["password", "totp", "passkey"],
    });
    // The current password still works as before.
    const pw = await e.api.post(
      "/api/me/password",
      { currentPassword: "a brand new passphrase", newPassword: PASSWORD },
      p.auth,
    );
    expect(pw.statusCode).toBe(200);
  });

  it("turns TOTP on and off and makes recovery codes with a passkey", async () => {
    setup({ auth: { requireTotp: "none" } });
    const p = await person("alice");
    const begin = await e.api.post("/api/me/totp/begin", { passkey: await proof(p) }, p.auth);
    expect(begin.statusCode).toBe(200);
    const secret = begin.json().secret as string;
    const confirm = await e.api.post("/api/me/totp/confirm", { code: e.totpNow(secret) }, p.auth);
    expect(confirm.statusCode).toBe(200);

    const codes = await e.api.post("/api/me/recovery-codes", { passkey: await proof(p) }, p.auth);
    expect(codes.statusCode).toBe(200);
    expect(codes.json().recoveryCodes).toHaveLength(10);

    const bad = await e.api.post(
      "/api/me/totp/disable",
      { passkey: await proof(p, { uv: false }) },
      p.auth,
    );
    expect(bad.json().error.code).toBe("invalid_passkey");
    const off = await e.api.post("/api/me/totp/disable", { passkey: await proof(p) }, p.auth);
    expect(off.statusCode).toBe(200);
    expect((await e.api.get("/api/me", p.auth)).json().totpEnabled).toBe(false);
    // Passkeys are untouched by turning TOTP off.
    expect((await e.api.get("/api/me/passkeys", p.auth)).json().passkeys).toHaveLength(1);
  });

  it("keeps the old password + code bodies working", async () => {
    setup({ auth: { requireTotp: "none" } });
    const a = await e.addUser("old");
    const auth: CallOptions = { cookie: (await e.login(a)).cookie };
    const { secret } = await e.enrolTotp(auth);
    e.clock.t += 30_000;
    const codes = await e.api.post(
      "/api/me/recovery-codes",
      { password: PASSWORD, code: e.totpNow(secret) },
      auth,
    );
    expect(codes.statusCode).toBe(200);
    const onlyPw = await e.api.post("/api/me/recovery-codes", { password: PASSWORD }, auth);
    expect(onlyPw.json().error).toMatchObject({
      code: "step_up_required",
      factors: ["password", "totp"],
    });
    e.clock.t += 30_000;
    const off = await e.api.post(
      "/api/me/totp/disable",
      { password: PASSWORD, code: e.totpNow(secret) },
      auth,
    );
    expect(off.statusCode).toBe(200);
  });
});

describe("passkey for MCP consent with admin scopes", () => {
  const REDIRECT = "https://claude.example/callback";
  const form = (o: Record<string, string>) => new URLSearchParams(o).toString();

  async function request(cookie: string) {
    const reg = await e.api.post("/oauth/register", {
      client_name: "Claude",
      redirect_uris: [REDIRECT],
    });
    const clientId = reg.json().client_id as string;
    const challenge = createHash("sha256")
      .update(randomBytes(32).toString("base64url"))
      .digest("base64url");
    const res = await e.api.get(
      `/oauth/authorize?${form({
        response_type: "code",
        client_id: clientId,
        redirect_uri: REDIRECT,
        code_challenge: challenge,
        code_challenge_method: "S256",
        resource: `${PUBLIC_URL}/mcp`,
        state: "s",
        scope: "library:read admin:read",
      })}`,
      { cookie },
    );
    expect(res.statusCode).toBe(302);
    return new URL(res.headers.location as string).searchParams.get("request") as string;
  }

  it("accepts a passkey proof in place of the code, also without TOTP", async () => {
    setup({ mcp: {}, auth: { requireTotp: "none" } });
    const root = await person("root", { admin: true });
    const cookie = root.auth.cookie as string;
    const id = await request(cookie);
    const view = OAuthRequestView.parse(
      (await e.api.get(`/api/oauth/requests/${id}`, { cookie })).json(),
    );
    expect(view.passkeyAllowedForAdminScopes).toBe(true);

    const missing = await e.api.post(
      "/api/oauth/consent",
      { request: id, scopes: ["admin:read"], approve: true },
      { cookie },
    );
    expect(missing.json().error.code).toBe("totp_required");
    const bad = await e.api.post(
      "/api/oauth/consent",
      {
        request: id,
        scopes: ["admin:read"],
        approve: true,
        passkey: await proof(root, { uv: false }),
      },
      { cookie },
    );
    expect(bad.json().error.code).toBe("invalid_passkey");
    const ok = await e.api.post(
      "/api/oauth/consent",
      { request: id, scopes: ["admin:read"], approve: true, passkey: await proof(root) },
      { cookie },
    );
    expect(ok.statusCode).toBe(200);
    expect(audits("oauth.granted").at(-1)).toMatchObject({ stepUp: "passkey" });
  });

  it("tells a user without TOTP or a passkey to set one up", async () => {
    setup({ mcp: {}, auth: { requireTotp: "none" } });
    const a = await e.addUser("root", { admin: true });
    const { cookie } = await e.login(a);
    const id = await request(cookie);
    const view = (await e.api.get(`/api/oauth/requests/${id}`, { cookie })).json();
    expect(view.passkeyAllowedForAdminScopes).toBe(false);
    const res = await e.api.post(
      "/api/oauth/consent",
      { request: id, scopes: ["admin:read"], approve: true },
      { cookie },
    );
    expect(res.json().error.message).toMatch(/two-factor authentication or a passkey/);
  });
});
