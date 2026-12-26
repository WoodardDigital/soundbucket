import {
  AdminPasskeysResponse,
  MeResponse,
  OAuthRequestView,
  PasskeyOptionsResponse,
  PasskeyResponse,
  PasskeysListResponse,
  StepUpFields,
  VersionResponse,
} from "@soundbucket/api";
import { afterEach, describe, expect, it } from "vitest";
import { CEREMONY_TTL_MS } from "../../src/auth/passkey-ceremonies.js";
import { androidOrigin } from "../../src/auth/passkey-rp.js";
import { MAX_PASSKEYS } from "../../src/auth/passkeys.js";
import { LOGIN_ACCOUNT_LIMIT } from "../../src/auth/rate-limit.js";
import {
  type Account,
  type CallOptions,
  type HttpEnv,
  type HttpEnvOptions,
  makeHttpEnv,
  PASSWORD,
} from "../helpers/http-env.js";
import { type CoseAlg, SoftAuthenticator } from "../helpers/soft-authenticator.js";

const FP =
  "AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99";
const none = { requireTotp: "none" as const };

let e: HttpEnv;
afterEach(async () => {
  await e?.cleanup();
});

function setup(opts: HttpEnvOptions = {}) {
  e = makeHttpEnv({ auth: none, ...opts });
  return e;
}

const origin = () => e.publicUrl as string;
const soft = (o: { alg?: CoseAlg; origin?: string; counterStep?: number } = {}) =>
  new SoftAuthenticator({ origin: o.origin ?? origin(), alg: o.alg, counterStep: o.counterStep });

async function member(name = "alice") {
  const a = await e.addUser(name);
  const { cookie } = await e.login(a);
  return { account: a, auth: { cookie } as CallOptions };
}

/** Register a passkey through the API with the password as the step-up proof. */
async function register(
  auth: CallOptions,
  authn: SoftAuthenticator,
  o: { name?: string; proof?: Record<string, unknown> } = {},
) {
  const opts = await e.api.post(
    "/api/me/passkeys/options",
    o.proof ?? { currentPassword: PASSWORD },
    auth,
  );
  if (opts.statusCode !== 200) return opts;
  const { ceremony, publicKey } = opts.json();
  return e.api.post(
    "/api/me/passkeys",
    { ceremony, response: authn.register(publicKey), name: o.name },
    auth,
  );
}

async function loginOptions(o: CallOptions = {}) {
  const res = await e.api.post("/api/auth/passkey/options", {}, o);
  expect(res.statusCode).toBe(200);
  return res.json() as { ceremony: string; publicKey: Record<string, unknown> };
}

async function passkeyLogin(
  authn: SoftAuthenticator,
  o: Parameters<SoftAuthenticator["authenticate"]>[1] & {
    body?: Record<string, unknown>;
    call?: CallOptions;
  } = {},
) {
  const { ceremony, publicKey } = await loginOptions(o.call);
  const response = authn.authenticate(publicKey, o);
  return e.api.post("/api/auth/passkey/verify", { ceremony, response, ...o.body }, o.call);
}

const audits = (action: string) =>
  (
    e.opened.sqlite
      .prepare("SELECT target_user_id t, details_json d FROM audit_events WHERE action = ?")
      .all(action) as { t: string | null; d: string | null }[]
  ).map((r) => ({ t: r.t, d: r.d ? JSON.parse(r.d) : null }));

const rows = () =>
  e.opened.sqlite.prepare("SELECT * FROM passkeys ORDER BY created_at").all() as Record<
    string,
    unknown
  >[];

describe("passkey registration and sign-in", () => {
  for (const alg of [-7, -8, -257] as const) {
    it(`registers and signs in without a username (alg ${alg})`, async () => {
      setup();
      const { account, auth } = await member();
      const authn = soft({ alg });
      const reg = await register(auth, authn, { name: "Laptop" });
      expect(reg.statusCode).toBe(201);
      const view = reg.json().passkey;
      expect(view).toMatchObject({
        name: "Laptop",
        usable: true,
        rpId: "sb.example.test",
        lastUsedAt: null,
        deviceType: "single_device",
        synced: false,
        transports: ["internal", "hybrid"],
      });
      expect(Object.keys(view).sort()).toEqual(
        [
          "createdAt",
          "deviceType",
          "id",
          "lastUsedAt",
          "name",
          "rpId",
          "synced",
          "transports",
          "usable",
        ].sort(),
      );

      const res = await passkeyLogin(authn);
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({
        user: { id: account.id, username: "alice" },
        mfaSetupRequired: false,
      });
      expect(res.json().token).toBeUndefined();
      const cookie = e.cookieOf(res);
      expect(cookie).toMatch(/^__Host-sb_session=/);
      const me = await e.api.get("/api/me", { cookie });
      expect(me.statusCode).toBe(200);
      expect(MeResponse.parse(me.json()).passkeys).toEqual({
        available: true,
        rpId: "sb.example.test",
        origin: "https://sb.example.test",
        reason: null,
        count: 1,
        max: MAX_PASSKEYS,
      });
      const ok = audits("login.ok").at(-1);
      expect(ok?.d).toEqual({ kind: "web", method: "passkey", passkeyId: view.id });
      expect(rows()[0]?.last_used_at).toBe(e.clock.t);
      expect(rows()[0]?.sign_count).toBe(2);
    });
  }

  it("gives a device client a bearer token and keeps the device name", async () => {
    // Only the Android app's origin gets a bearer token (S6).
    setup({ androidCertSha256: [FP] });
    const { auth } = await member();
    const authn = soft({ origin: androidOrigin(FP) });
    expect((await register(auth, authn)).statusCode).toBe(201);
    const res = await passkeyLogin(authn, {
      body: { client: "device", deviceName: "Pixel 9" },
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers["set-cookie"]).toBeUndefined();
    const token = res.json().token as string;
    const sessions = (await e.api.get("/api/me/sessions", { bearer: token })).json().sessions;
    expect(sessions.find((s: { current: boolean }) => s.current).deviceName).toBe("Pixel 9");
  });

  it("names a passkey 'Passkey' by default, lists newest first, renames and removes", async () => {
    setup();
    const { account, auth } = await member();
    const a = soft();
    const first = (await register(auth, a)).json().passkey;
    e.clock.t += 1000;
    const second = (await register(auth, soft(), { name: "  Phone  " })).json().passkey;
    expect(first.name).toBe("Passkey");
    expect(second.name).toBe("Phone");
    const list = PasskeysListResponse.parse((await e.api.get("/api/me/passkeys", auth)).json());
    expect(list.passkeys.map((p) => p.id)).toEqual([second.id, first.id]);
    expect(list.max).toBe(10);
    // One user handle for all of a user's passkeys.
    const handles = new Set(rows().map((r) => r.user_handle));
    expect(handles.size).toBe(1);
    expect([...handles][0]).not.toContain(account.id);

    const bad = await e.api.patch(`/api/me/passkeys/${first.id}`, { name: "a\u0007b" }, auth);
    expect(bad.statusCode).toBe(400);
    const ren = await e.api.patch(`/api/me/passkeys/${first.id}`, { name: "YubiKey" }, auth);
    expect(ren.json().passkey.name).toBe("YubiKey");
    // Removing needs no step-up (D8).
    const del = await e.api.delete(`/api/me/passkeys/${first.id}`, auth);
    expect(del.json()).toEqual({ ok: true });
    expect(audits("passkey.rename")[0]?.d).toEqual({ passkeyId: first.id, name: "YubiKey" });
    expect(audits("passkey.remove")[0]?.d).toEqual({ passkeyId: first.id, name: "YubiKey" });
    expect(audits("passkey.add").map((r) => r.d.passkeyId)).toEqual([first.id, second.id]);
    // The removed one no longer signs in.
    const res = await passkeyLogin(a);
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe("invalid_credentials");
  });

  it("gives a user with no passkeys left a fresh handle next time", async () => {
    setup();
    const { auth } = await member();
    const p = (await register(auth, soft())).json().passkey;
    const h1 = rows()[0]?.user_handle;
    await e.api.delete(`/api/me/passkeys/${p.id}`, auth);
    await register(auth, soft());
    expect(rows()[0]?.user_handle).not.toBe(h1);
  });

  it("someone else's passkey looks missing", async () => {
    setup();
    const alice = await member("alice");
    const bob = await member("bob");
    const p = (await register(alice.auth, soft())).json().passkey;
    expect((await e.api.delete(`/api/me/passkeys/${p.id}`, bob.auth)).statusCode).toBe(404);
    const ren = await e.api.patch(`/api/me/passkeys/${p.id}`, { name: "x" }, bob.auth);
    expect(ren.json().error.code).toBe("passkey_not_found");
    expect((await e.api.get("/api/me/passkeys", bob.auth)).json().passkeys).toEqual([]);
  });

  it("registration needs a step-up and refuses a wrong password", async () => {
    setup();
    const { auth } = await member();
    const none = await e.api.post("/api/me/passkeys/options", {}, auth);
    expect(none.statusCode).toBe(403);
    expect(none.json().error).toMatchObject({ code: "step_up_required", factors: ["password"] });
    const wrong = await e.api.post(
      "/api/me/passkeys/options",
      { currentPassword: "wrong wrong wrong" },
      auth,
    );
    expect(wrong.json().error.code).toBe("step_up_failed");
  });

  it("asks for the TOTP code too when two-factor is on", async () => {
    setup();
    const { auth } = await member();
    const { secret } = await e.enrolTotp(auth);
    const pw = await e.api.post("/api/me/passkeys/options", { currentPassword: PASSWORD }, auth);
    expect(pw.json().error).toMatchObject({
      code: "step_up_required",
      factors: ["password", "totp"],
    });
    expect((await register(auth, soft(), { proof: e.stepUp(secret) })).statusCode).toBe(201);
    // With a passkey, the factors name it as an alternative.
    const again = await e.api.post("/api/me/passkeys/options", {}, auth);
    expect(again.json().error.factors).toEqual(["password", "totp", "passkey"]);
  });

  it("refuses an authenticator that did not verify the user (D2)", async () => {
    setup();
    const { auth } = await member();
    const opts = (
      await e.api.post("/api/me/passkeys/options", { currentPassword: PASSWORD }, auth)
    ).json();
    expect(opts.publicKey.authenticatorSelection).toMatchObject({
      residentKey: "required",
      userVerification: "required",
    });
    expect(opts.publicKey.authenticatorSelection.authenticatorAttachment).toBeUndefined();
    expect(opts.publicKey.attestation).toBe("none");
    expect(opts.publicKey.pubKeyCredParams.map((p: { alg: number }) => p.alg)).toEqual([
      -8, -7, -257,
    ]);
    const res = await e.api.post(
      "/api/me/passkeys",
      { ceremony: opts.ceremony, response: soft().register(opts.publicKey, { uv: false }) },
      auth,
    );
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe("passkey_verification_failed");
    expect(rows()).toEqual([]);
  });

  it("refuses a registration for another origin or RP id", async () => {
    setup();
    const { auth } = await member();
    for (const o of [{ origin: "https://evil.example" }, { rpId: "evil.example" }]) {
      const opts = (
        await e.api.post("/api/me/passkeys/options", { currentPassword: PASSWORD }, auth)
      ).json();
      const res = await e.api.post(
        "/api/me/passkeys",
        { ceremony: opts.ceremony, response: soft().register(opts.publicKey, o) },
        auth,
      );
      expect(res.json().error.code).toBe("passkey_verification_failed");
    }
  });

  it("binds a registration ceremony to its user and session, once", async () => {
    setup();
    const alice = await member("alice");
    const bob = await member("bob");
    const second = await e.login(alice.account);
    const opts = (
      await e.api.post("/api/me/passkeys/options", { currentPassword: PASSWORD }, alice.auth)
    ).json();
    const authn = soft();
    const response = authn.register(opts.publicKey);
    for (const who of [bob.auth, { cookie: second.cookie }]) {
      const res = await e.api.post("/api/me/passkeys", { ceremony: opts.ceremony, response }, who);
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe("invalid_challenge");
    }
    // Spent by the failed attempts: even the right session cannot use it now.
    const res = await e.api.post(
      "/api/me/passkeys",
      { ceremony: opts.ceremony, response },
      alice.auth,
    );
    expect(res.json().error.code).toBe("invalid_challenge");
  });

  it("allows one credential per account across all users", async () => {
    setup();
    const alice = await member("alice");
    const bob = await member("bob");
    const authn = soft();
    expect((await register(alice.auth, authn)).statusCode).toBe(201);
    const cred = authn.credentials[0];
    if (!cred) throw new Error("no credential");
    // The same authenticator credential offered again, for bob and for alice.
    for (const who of [bob.auth, alice.auth]) {
      const opts = (
        await e.api.post("/api/me/passkeys/options", { currentPassword: PASSWORD }, who)
      ).json();
      const res = await e.api.post(
        "/api/me/passkeys",
        { ceremony: opts.ceremony, response: authn.register(opts.publicKey, { reuse: cred }) },
        who,
      );
      expect(res.statusCode).toBe(409);
      expect(res.json().error.code).toBe("passkey_exists");
    }
    expect(rows()).toHaveLength(1);
    // Alice's sign-in still lands on alice.
    const res = await passkeyLogin(authn, { credential: cred });
    expect(res.json().user.username).toBe("alice");
  });

  it("excludes the user's own passkeys when registering another", async () => {
    setup();
    const { auth } = await member();
    const authn = soft();
    await register(auth, authn);
    const opts = (
      await e.api.post("/api/me/passkeys/options", { currentPassword: PASSWORD }, auth)
    ).json();
    expect(opts.publicKey.excludeCredentials).toEqual([
      {
        id: authn.credentials[0]?.id.toString("base64url"),
        type: "public-key",
        transports: ["internal", "hybrid"],
      },
    ]);
    expect(opts.publicKey.user.name).toBe("alice");
  });

  it("enforces the limit of 10 passkeys", async () => {
    setup();
    const { auth } = await member();
    for (let i = 0; i < MAX_PASSKEYS; i++) {
      expect((await register(auth, soft())).statusCode).toBe(201);
    }
    const res = await e.api.post("/api/me/passkeys/options", { currentPassword: PASSWORD }, auth);
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe("passkey_limit");
  });

  it("limits registrations to 10 per hour per user", async () => {
    setup();
    const { auth } = await member();
    const codes: number[] = [];
    for (let i = 0; i < 11; i++) {
      codes.push(
        (await e.api.post("/api/me/passkeys/options", { currentPassword: PASSWORD }, auth))
          .statusCode,
      );
    }
    expect(codes.slice(0, 10).every((c) => c === 200)).toBe(true);
    expect(codes[10]).toBe(429);
  });
});

describe("passkey sign-in failures", () => {
  async function ready(opts: HttpEnvOptions = {}) {
    setup(opts);
    const m = await member();
    const authn = soft();
    expect((await register(m.auth, authn)).statusCode).toBe(201);
    return { ...m, authn };
  }

  const expectGeneric = (res: Awaited<ReturnType<typeof passkeyLogin>>) => {
    expect(res.statusCode).toBe(401);
    expect(res.json().error).toEqual({
      code: "invalid_credentials",
      message: "invalid credentials",
    });
  };

  it("refuses a response signed for another origin", async () => {
    const { authn } = await ready();
    expectGeneric(await passkeyLogin(authn, { origin: "https://evil.example" }));
    expect(audits("login.fail").at(-1)?.d).toMatchObject({
      method: "passkey",
      reason: "bad_signature",
    });
  });

  it("refuses a response for another RP id", async () => {
    const { authn } = await ready();
    expectGeneric(await passkeyLogin(authn, { rpId: "evil.example" }));
  });

  it("refuses an assertion without user verification", async () => {
    const { authn } = await ready();
    expectGeneric(await passkeyLogin(authn, { uv: false }));
  });

  it("refuses a replayed response, an expired and a cross-purpose ceremony", async () => {
    const { authn, auth } = await ready();
    const { ceremony, publicKey } = await loginOptions();
    const response = authn.authenticate(publicKey);
    expect((await e.api.post("/api/auth/passkey/verify", { ceremony, response })).statusCode).toBe(
      200,
    );
    const replay = await e.api.post("/api/auth/passkey/verify", { ceremony, response });
    expect(replay.statusCode).toBe(401);
    expect(replay.json().error.code).toBe("invalid_challenge");

    const late = await loginOptions();
    e.clock.t += CEREMONY_TTL_MS;
    const lateRes = await e.api.post("/api/auth/passkey/verify", {
      ceremony: late.ceremony,
      response: authn.authenticate(late.publicKey),
    });
    expect(lateRes.json().error.code).toBe("invalid_challenge");

    // A step-up ceremony cannot be spent as a sign-in.
    const step = (await e.api.post("/api/me/passkeys/step-up", {}, auth)).json();
    const cross = await e.api.post("/api/auth/passkey/verify", {
      ceremony: step.ceremony,
      response: authn.authenticate(step.publicKey),
    });
    expect(cross.json().error.code).toBe("invalid_challenge");

    // The challenge of one ceremony does not fit another.
    const a = await loginOptions();
    const b = await loginOptions();
    const mixed = await e.api.post("/api/auth/passkey/verify", {
      ceremony: b.ceremony,
      response: authn.authenticate(a.publicKey),
    });
    expectGeneric(mixed);
  });

  it("refuses an unknown credential and a user handle that does not match", async () => {
    const { authn } = await ready();
    const stranger = soft();
    stranger.register({ rp: { id: "sb.example.test" }, user: { id: "aGFuZGxl" }, challenge: "c" });
    expectGeneric(await passkeyLogin(stranger));
    expect(audits("login.fail").at(-1)?.d.reason).toBe("unknown_credential");
    expectGeneric(await passkeyLogin(authn, { userHandle: "b3RoZXI" }));
    expect(audits("login.fail").at(-1)?.d.reason).toBe("user_handle");
    // Without a handle the row decides the account.
    expect((await passkeyLogin(authn, { userHandle: null })).statusCode).toBe(200);
  });

  it("refuses a disabled user and works again once re-enabled", async () => {
    const { authn, account } = await ready();
    e.svc.users.disable(account.id);
    expectGeneric(await passkeyLogin(authn));
    expect(audits("login.fail").at(-1)?.d.reason).toBe("disabled");
    e.svc.users.enable(account.id);
    expect((await passkeyLogin(authn)).statusCode).toBe(200);
  });

  it("refuses a counter that went backwards, keeps the row, accepts both-zero", async () => {
    const { authn, account } = await ready();
    expect((await passkeyLogin(authn, { counter: 10 })).statusCode).toBe(200);
    expectGeneric(await passkeyLogin(authn, { counter: 5 }));
    expect(audits("login.fail").at(-1)?.d.reason).toBe("counter");
    const reg = audits("passkey.counter_regression");
    expect(reg).toHaveLength(1);
    expect(reg[0]?.t).toBe(account.id);
    expect(Object.keys(reg[0]?.d)).toEqual(["passkeyId"]);
    expect(rows()).toHaveLength(1);
    expect(e.logs.some((l) => l.level === 40 && String(l.msg).includes("counter"))).toBe(true);

    // A response with a bad signature does not raise the alarm.
    const { ceremony, publicKey } = await loginOptions();
    const r = authn.authenticate(publicKey, { counter: 1 });
    r.response.signature = Buffer.from("nope").toString("base64url");
    expectGeneric(await e.api.post("/api/auth/passkey/verify", { ceremony, response: r }));
    expect(audits("passkey.counter_regression")).toHaveLength(1);

    // Synced passkeys always say 0: accepted every time.
    const synced = soft({ counterStep: 0 });
    const s2 = await member("bob");
    expect((await register(s2.auth, synced)).statusCode).toBe(201);
    expect((await passkeyLogin(synced)).statusCode).toBe(200);
    expect((await passkeyLogin(synced)).statusCode).toBe(200);
  });

  it("records a changed backed-up flag", async () => {
    setup();
    const { auth } = await member();
    const authn = new SoftAuthenticator({ origin: origin(), backupEligible: true });
    const view = (await register(auth, authn)).json().passkey;
    expect(view).toMatchObject({ deviceType: "multi_device", synced: false });
    (authn.opts as { backedUp?: boolean }).backedUp = true;
    expect((await passkeyLogin(authn)).statusCode).toBe(200);
    const list = (await e.api.get("/api/me/passkeys", auth)).json().passkeys;
    expect(list[0].synced).toBe(true);
  });

  it("never matches a row made for another host, and marks it unusable", async () => {
    const { authn, auth } = await ready();
    e.opened.sqlite.prepare("UPDATE passkeys SET rp_id = 'old.example.test'").run();
    expectGeneric(await passkeyLogin(authn));
    const list = (await e.api.get("/api/me/passkeys", auth)).json().passkeys;
    expect(list[0]).toMatchObject({ usable: false, rpId: "old.example.test" });
    expect((await e.api.get("/api/me", auth)).json().passkeys.count).toBe(0);
    expect((await e.api.post("/api/me/passkeys/step-up", {}, auth)).json().error.code).toBe(
      "no_passkeys",
    );
  });

  it("accepts the Android origin only for a configured fingerprint", async () => {
    setup({ androidCertSha256: [FP] });
    const { auth } = await member();
    const app = soft({ origin: androidOrigin(FP) });
    expect((await register(auth, app)).statusCode).toBe(201);
    expect((await passkeyLogin(app, { body: { client: "device" } })).statusCode).toBe(200);
    await e.cleanup();

    setup();
    const m = await member();
    const opts = (
      await e.api.post("/api/me/passkeys/options", { currentPassword: PASSWORD }, m.auth)
    ).json();
    const res = await e.api.post(
      "/api/me/passkeys",
      {
        ceremony: opts.ceremony,
        response: soft({ origin: androidOrigin(FP) }).register(opts.publicKey),
      },
      m.auth,
    );
    expect(res.json().error.code).toBe("passkey_verification_failed");
  });

  it("signs in while the username is locked out for passwords", async () => {
    const { authn, account } = await ready();
    for (let i = 0; i < LOGIN_ACCOUNT_LIMIT; i++) {
      await e.api.post(
        "/api/auth/login",
        { username: account.username, password: "wrong wrong wrong" },
        { ip: `198.51.100.${i + 1}` },
      );
    }
    const locked = await e.api.post(
      "/api/auth/login",
      { username: account.username, password: PASSWORD },
      { ip: "203.0.113.9" },
    );
    expect(locked.statusCode).toBe(429);
    const res = await passkeyLogin(authn, { call: { ip: "203.0.113.9" } });
    expect(res.statusCode).toBe(200);
    // ...and passkey failures never count against the password limits.
    for (let i = 0; i < 5; i++) await passkeyLogin(authn, { uv: false, call: { ip: "192.0.2.1" } });
    expect(e.svc.rateLimiters.loginIp.check("192.0.2.1").allowed).toBe(true);
  });

  it("limits failed sign-ins per address (30 per 15 minutes)", async () => {
    const { authn } = await ready();
    const call = { ip: "192.0.2.7" };
    for (let i = 0; i < 30; i++) {
      expectGeneric(await passkeyLogin(authn, { uv: false, call }));
    }
    const res = await passkeyLogin(authn, { call });
    expect(res.statusCode).toBe(429);
    expect(audits("rate_limit").at(-1)?.d.scope).toBe("passkey_ip");
    // Another address is not affected.
    expect((await passkeyLogin(authn, { call: { ip: "192.0.2.8" } })).statusCode).toBe(200);
  });

  it("limits options per address (60 per 15 minutes, every request)", async () => {
    setup();
    const call = { ip: "192.0.2.9" };
    for (let i = 0; i < 60; i++) {
      expect((await e.api.post("/api/auth/passkey/options", {}, call)).statusCode).toBe(200);
    }
    const res = await e.api.post("/api/auth/passkey/options", {}, call);
    expect(res.statusCode).toBe(429);
    expect(res.headers["retry-after"]).toBeDefined();
  });

  it("sign-in options take no username and reveal nothing", async () => {
    await ready();
    const a = await e.api.post("/api/auth/passkey/options", { username: "alice" });
    const b = await e.api.post("/api/auth/passkey/options", { username: "nobody-at-all" });
    const c = await e.api.post("/api/auth/passkey/options", {});
    for (const r of [a, b, c]) {
      expect(r.statusCode).toBe(200);
      const pk = r.json().publicKey;
      expect(pk.allowCredentials ?? []).toEqual([]);
      expect(pk.userVerification).toBe("required");
      expect(pk.rpId).toBe("sb.example.test");
      expect(pk.timeout).toBe(120000);
    }
    const shape = (r: typeof a) =>
      JSON.stringify(r.json(), (_k, v) => (typeof v === "string" ? "s" : v));
    expect(shape(a)).toBe(shape(b));
    expect(shape(b)).toBe(shape(c));
  });

  it("keeps credential ids, keys and challenges out of audit rows and logs", async () => {
    const { authn } = await ready();
    const { ceremony, publicKey } = await loginOptions();
    const response = authn.authenticate(publicKey);
    expect((await e.api.post("/api/auth/passkey/verify", { ceremony, response })).statusCode).toBe(
      200,
    );
    await passkeyLogin(authn, { uv: false });
    const all = JSON.stringify(
      e.opened.sqlite.prepare("SELECT details_json FROM audit_events").all(),
    );
    const logs = JSON.stringify(e.logs);
    for (const secret of [response.id, publicKey.challenge as string, ceremony]) {
      expect(all).not.toContain(secret);
      expect(logs).not.toContain(secret);
    }
  });
});

describe("contract", () => {
  it("parses the server's answers, and older servers' answers without the new fields", async () => {
    setup();
    const { account, auth } = await member();
    const admin = await e.addUser("root", { admin: true });
    const adminAuth = { cookie: (await e.login(admin)).cookie };
    const authn = soft();
    const opts = await e.api.post("/api/me/passkeys/options", { currentPassword: PASSWORD }, auth);
    const parsed = PasskeyOptionsResponse.parse(opts.json());
    const reg = await e.api.post(
      "/api/me/passkeys",
      { ceremony: parsed.ceremony, response: authn.register(parsed.publicKey) },
      auth,
    );
    PasskeyResponse.parse(reg.json());
    PasskeysListResponse.parse((await e.api.get("/api/me/passkeys", auth)).json());
    AdminPasskeysResponse.parse(
      (await e.api.get(`/api/admin/users/${account.id}/passkeys`, adminAuth)).json(),
    );
    PasskeyOptionsResponse.parse((await e.api.post("/api/me/passkeys/step-up", {}, auth)).json());
    expect(VersionResponse.parse({ version: "1.0.0" }).passkeys).toBeUndefined();
    const me = (await e.api.get("/api/me", auth)).json();
    delete me.passkeys;
    expect(MeResponse.parse(me).passkeys).toBeUndefined();
    expect(
      OAuthRequestView.safeParse({
        id: "r",
        clientName: "c",
        clientKind: "dynamic",
        clientHost: null,
        redirectHost: "x",
        scopes: [],
        requiredScopes: [],
        totpRequiredForAdminScopes: false,
        reconnect: false,
      }).success,
    ).toBe(true);
    // Old step-up bodies still parse; the passkey proof is checked loosely.
    expect(StepUpFields.safeParse({ currentPassword: "x", totpCode: "1" }).success).toBe(true);
    const big = {
      ceremony: "c",
      response: {
        id: "a",
        rawId: "a",
        type: "public-key",
        response: { clientDataJSON: "x".repeat(20_000), authenticatorData: "", signature: "" },
      },
    };
    expect(StepUpFields.safeParse({ passkey: big }).success).toBe(false);
  });
});

describe("passkey availability", () => {
  it("reports availability in /api/version and /api/me", async () => {
    setup();
    const v = VersionResponse.parse((await e.api.get("/api/version")).json());
    expect(v.passkeys).toEqual({ available: true, rpId: "sb.example.test" });
  });

  for (const [url, reason] of [
    ["http://sb.lan:8080", "public_url_not_https"],
    ["https://192.168.1.20", "public_url_is_ip"],
    [null, "no_public_url"],
  ] as const) {
    it(`is unavailable for ${url ?? "no public URL"} (${reason})`, async () => {
      setup({ publicUrl: url });
      const admin = await e.addUser("root", { admin: true });
      const adminAuth = { cookie: (await e.login(admin)).cookie };
      const { auth } = await member();
      expect((await e.api.get("/api/version")).json().passkeys).toEqual({
        available: false,
        rpId: null,
      });
      const me = (await e.api.get("/api/me", auth)).json().passkeys;
      expect(me).toEqual({
        available: false,
        rpId: null,
        origin: null,
        reason: null,
        count: 0,
        max: 10,
      });
      expect((await e.api.get("/api/me", adminAuth)).json().passkeys.reason).toBe(reason);

      const opts = await e.api.post("/api/auth/passkey/options", {});
      expect(opts.statusCode).toBe(404);
      expect(opts.json().error).toEqual({
        code: "passkeys_unavailable",
        message: "passkeys are not available on this server",
      });
      const reg = await e.api.post(
        "/api/me/passkeys/options",
        { currentPassword: PASSWORD },
        adminAuth,
      );
      expect(reg.json().error).toMatchObject({ code: "passkeys_unavailable", reason });
      // Listing still works (rows made elsewhere can be removed).
      expect((await e.api.get("/api/me/passkeys", auth)).statusCode).toBe(200);
      expect(e.logs.some((l) => l.msg === `passkeys: off (${reason})`)).toBe(true);
    });
  }
});

describe("admin passkey actions", () => {
  async function adminAndMember() {
    setup();
    const admin = await e.addUser("root", { admin: true });
    const adminAuth: CallOptions = { cookie: (await e.login(admin)).cookie };
    const m = await member();
    return { admin, adminAuth, ...m };
  }

  it("lists, counts and removes a user's passkeys; resets leave them alone (D4)", async () => {
    const { adminAuth, account, auth } = await adminAndMember();
    const one = (await register(auth, soft(), { name: "One" })).json().passkey;
    e.clock.t += 1000;
    await register(auth, soft(), { name: "Two" });
    e.clock.t += 1000;
    await register(auth, soft(), { name: "Three" });

    const users = (await e.api.get("/api/admin/users", adminAuth)).json().users;
    expect(users.find((u: Account) => u.id === account.id).passkeyCount).toBe(3);
    expect(users.find((u: Account) => u.username === "root").passkeyCount).toBe(0);
    expect(
      (await e.api.get(`/api/admin/users/${account.id}`, adminAuth)).json().user.passkeyCount,
    ).toBe(3);
    const list = (await e.api.get(`/api/admin/users/${account.id}/passkeys`, adminAuth)).json();
    expect(list.passkeys.map((p: { name: string }) => p.name)).toEqual(["Three", "Two", "One"]);

    // Password reset link and TOTP reset do not touch passkeys.
    const reset = await e.api.post(
      `/api/admin/users/${account.id}/password-reset`,
      { currentPassword: PASSWORD },
      adminAuth,
    );
    expect(reset.statusCode).toBe(200);
    const totp = await e.api.post(
      `/api/admin/users/${account.id}/totp-reset`,
      { currentPassword: PASSWORD },
      adminAuth,
    );
    expect(totp.statusCode).toBe(200);
    expect(rows()).toHaveLength(3);
    // (The TOTP reset ended the member's sessions; sign in again for the check below.)
    const fresh: CallOptions = { cookie: (await e.login(account)).cookie };

    const del = await e.api.delete(`/api/admin/users/${account.id}/passkeys/${one.id}`, adminAuth);
    expect(del.json()).toEqual({ ok: true });
    expect(
      (await e.api.delete(`/api/admin/users/${account.id}/passkeys/${one.id}`, adminAuth))
        .statusCode,
    ).toBe(404);
    const all = await e.api.delete(`/api/admin/users/${account.id}/passkeys`, adminAuth);
    expect(all.json()).toEqual({ removed: 2 });
    const removes = audits("passkey.remove");
    expect(removes.map((r) => r.t)).toEqual([account.id, account.id]);
    expect(removes[1]?.d).toEqual({ all: true, removed: 2 });
    // Sessions are not ended by removing passkeys.
    expect((await e.api.get("/api/me", fresh)).statusCode).toBe(200);
  });

  it("members cannot reach the admin passkey routes", async () => {
    const { account, auth } = await adminAndMember();
    expect((await e.api.get(`/api/admin/users/${account.id}/passkeys`, auth)).statusCode).toBe(403);
    expect((await e.api.delete(`/api/admin/users/${account.id}/passkeys`, auth)).statusCode).toBe(
      403,
    );
  });

  it("deletes a user's passkeys with the user (foreign key cascade)", async () => {
    const { account, auth } = await adminAndMember();
    await register(auth, soft());
    e.opened.sqlite.prepare("DELETE FROM sessions WHERE user_id = ?").run(account.id);
    e.opened.sqlite.prepare("DELETE FROM audit_events").run();
    e.opened.sqlite.prepare("DELETE FROM users WHERE id = ?").run(account.id);
    expect(rows()).toEqual([]);
  });

  it("a restricted (TOTP setup pending) session cannot reach the passkey routes", async () => {
    setup({ auth: { requireTotp: "all" } });
    const a = await e.addUser("pending");
    const { cookie } = await e.login(a);
    for (const [m, url] of [
      ["GET", "/api/me/passkeys"],
      ["POST", "/api/me/passkeys/options"],
      ["POST", "/api/me/passkeys/step-up"],
    ] as const) {
      const res =
        m === "GET"
          ? await e.api.get(url, { cookie })
          : await e.api.post(url, { currentPassword: PASSWORD }, { cookie });
      expect(res.json().error.code).toBe("mfa_setup_required");
    }
  });
});
