import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { hashToken } from "../../src/auth/crypto.js";
import type { AuthError } from "../../src/auth/errors.js";
import type { LibraryRole } from "../../src/db/schema.js";
import { makeAuthEnv } from "../helpers/auth-env.js";

let env: ReturnType<typeof makeAuthEnv>;
let adminId: string;
beforeEach(() => {
  env = makeAuthEnv();
  adminId = env.svc.users.create({ username: "root", passwordHash: "h", isAdmin: true }).id;
});
afterEach(() => env.cleanup());

const code = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    return (e as AuthError).code;
  }
  return undefined;
};
const lib = (name: string, prefix: string) =>
  env.svc.libraries.create({ name, kind: "book", prefix });
const count = (table: string) =>
  (env.opened.sqlite.prepare(`SELECT count(*) n FROM ${table}`).get() as { n: number }).n;

describe("invites", () => {
  it("creates an invite storing only the hash, with the default 72 h expiry", () => {
    const { invite, code: c } = env.svc.invites.create({ createdBy: adminId, note: " for bob " });
    expect(invite.codeHash).toBe(hashToken(c));
    expect(JSON.stringify(env.opened.sqlite.prepare("SELECT * FROM invites").all())).not.toContain(
      c,
    );
    expect(invite).toMatchObject({ maxUses: 1, uses: 0, makeAdmin: false, note: "for bob" });
    expect(invite.expiresAt - invite.createdAt).toBe(72 * 3_600_000);
    expect(env.svc.invites.validate(c)).toMatchObject({ status: "ok" });
    expect(env.svc.invites.validate("nope")).toEqual({ status: "unknown" });
  });

  it("validates inputs and grants against existing libraries", () => {
    const l = lib("Books", "books");
    expect(code(() => env.svc.invites.create({ createdBy: adminId, maxUses: 0 }))).toBe(
      "invalid_invite",
    );
    expect(code(() => env.svc.invites.create({ createdBy: adminId, expiresInHours: 0 }))).toBe(
      "invalid_invite",
    );
    expect(
      code(() =>
        env.svc.invites.create({
          createdBy: adminId,
          grants: [{ libraryId: "nope", role: "listener" }],
        }),
      ),
    ).toBe("unknown_library");
    expect(
      code(() =>
        env.svc.invites.create({
          createdBy: adminId,
          grants: [{ libraryId: l.id, role: "root" as unknown as LibraryRole }],
        }),
      ),
    ).toBe("invalid_role");
    expect(count("invites")).toBe(0);
  });

  it("refuses two grants for the same library (accept could never apply both)", () => {
    const l = lib("Books", "books");
    expect(
      code(() =>
        env.svc.invites.create({
          createdBy: adminId,
          grants: [
            { libraryId: l.id, role: "listener" },
            { libraryId: l.id, role: "library_admin" },
          ],
        }),
      ),
    ).toBe("invalid_invite");
    expect(count("invites")).toBe(0);
  });

  it("accept creates the user, applies grants and increments uses in one go", () => {
    const l1 = lib("Books", "books");
    const l2 = lib("Music", "music");
    const { code: c } = env.svc.invites.create({
      createdBy: adminId,
      maxUses: 2,
      grants: [
        { libraryId: l1.id, role: "listener", canDownload: false },
        { libraryId: l2.id, role: "library_admin" },
      ],
    });
    const r = env.svc.invites.accept({
      code: c,
      username: "Bob",
      passwordHash: "hb",
      displayName: "Bob",
    });
    expect(r.user).toMatchObject({ username: "bob", isAdmin: false, passwordHash: "hb" });
    expect(r.invite.uses).toBe(1);
    expect(env.svc.libraries.getGrant(l1.id, r.user.id)).toMatchObject({
      role: "listener",
      canDownload: false,
      grantedBy: adminId,
    });
    expect(env.svc.libraries.getGrant(l2.id, r.user.id)?.role).toBe("library_admin");
    expect(env.svc.invites.validate(c)).toMatchObject({ status: "ok" });
    env.svc.invites.accept({ code: c, username: "carol", passwordHash: "hc" });
    expect(env.svc.invites.validate(c).status).toBe("used_up");
    expect(
      code(() => env.svc.invites.accept({ code: c, username: "dave", passwordHash: "h" })),
    ).toBe("invite_used_up");
    expect(env.svc.users.findByUsername("dave")).toBeUndefined();
  });

  it("make_admin creates an admin", () => {
    const { code: c } = env.svc.invites.create({ createdBy: adminId, makeAdmin: true });
    expect(
      env.svc.invites.accept({ code: c, username: "boss2", passwordHash: "h" }).user.isAdmin,
    ).toBe(true);
  });

  it("is atomic: a taken or invalid username leaves uses, users and grants untouched", () => {
    const l = lib("Books", "books");
    const { code: c, invite } = env.svc.invites.create({
      createdBy: adminId,
      grants: [{ libraryId: l.id, role: "listener" }],
    });
    expect(
      code(() => env.svc.invites.accept({ code: c, username: "ROOT", passwordHash: "h" })),
    ).toBe("username_taken");
    expect(code(() => env.svc.invites.accept({ code: c, username: "x", passwordHash: "h" }))).toBe(
      "invalid_username",
    );
    expect(env.svc.invites.get(invite.id)?.uses).toBe(0);
    expect(count("users")).toBe(1);
    expect(count("library_grants")).toBe(0);
    expect(
      env.svc.invites.accept({ code: c, username: "legit", passwordHash: "h" }).user.username,
    ).toBe("legit");
  });

  it("is atomic against a failing grant insert (rollback incl. the user)", () => {
    const l = lib("Books", "books");
    const { code: c, invite } = env.svc.invites.create({
      createdBy: adminId,
      grants: [{ libraryId: l.id, role: "listener" }],
    });
    // Break grant insertion: a trigger that aborts any insert into library_grants.
    env.opened.sqlite.exec(
      "CREATE TRIGGER boom BEFORE INSERT ON library_grants BEGIN SELECT RAISE(ABORT, 'boom'); END",
    );
    expect(() => env.svc.invites.accept({ code: c, username: "eve", passwordHash: "h" })).toThrow();
    expect(env.svc.invites.get(invite.id)?.uses).toBe(0);
    expect(env.svc.users.findByUsername("eve")).toBeUndefined();
  });

  it("expired, revoked and unknown codes cannot be accepted", () => {
    const a = env.svc.invites.create({ createdBy: adminId, expiresInHours: 1 });
    env.clock.t += 3_600_000;
    expect(env.svc.invites.validate(a.code).status).toBe("expired");
    expect(
      code(() => env.svc.invites.accept({ code: a.code, username: "late", passwordHash: "h" })),
    ).toBe("invite_expired");

    const b = env.svc.invites.create({ createdBy: adminId });
    expect(env.svc.invites.revoke(b.invite.id)).toBe(true);
    expect(env.svc.invites.revoke(b.invite.id)).toBe(false);
    expect(env.svc.invites.validate(b.code).status).toBe("revoked");
    expect(
      code(() => env.svc.invites.accept({ code: b.code, username: "gone", passwordHash: "h" })),
    ).toBe("invite_revoked");

    expect(
      code(() => env.svc.invites.accept({ code: "zzz", username: "who", passwordHash: "h" })),
    ).toBe("invalid_invite");
    expect(count("users")).toBe(1);
  });

  it("a library deleted after the invite was made is skipped, not fatal", () => {
    const l = lib("Gone", "gone");
    const { code: c } = env.svc.invites.create({
      createdBy: adminId,
      grants: [{ libraryId: l.id, role: "listener" }],
    });
    env.svc.libraries.delete(l.id);
    const r = env.svc.invites.accept({ code: c, username: "frank", passwordHash: "h" });
    expect(r.grants).toEqual([]);
  });

  it("list shows computed status, newest first", () => {
    const a = env.svc.invites.create({ createdBy: adminId });
    env.clock.t += 1000;
    const b = env.svc.invites.create({ createdBy: adminId });
    env.svc.invites.revoke(a.invite.id);
    const list = env.svc.invites.list();
    expect(list.map((x) => [x.invite.id, x.status])).toEqual([
      [b.invite.id, "ok"],
      [a.invite.id, "revoked"],
    ]);
  });
});

describe("password resets", () => {
  it("works once, sets the password and revokes every session", () => {
    const u = env.svc.users.create({ username: "reset1", passwordHash: "old" });
    const s = env.svc.sessions.create({ userId: u.id, kind: "web" });
    const { token, expiresAt } = env.svc.resets.create({ userId: u.id, createdBy: adminId });
    expect(expiresAt - env.clock.t).toBe(24 * 3_600_000);
    expect(env.svc.resets.validate(token)).toEqual({ ok: true, userId: u.id });
    expect(env.svc.resets.consume(token, "new")).toEqual({ ok: true, userId: u.id });
    expect(env.svc.users.getById(u.id)?.passwordHash).toBe("new");
    expect(env.svc.sessions.resolve(s.token)).toBeNull();
    expect(env.svc.resets.consume(token, "again")).toEqual({ ok: false, reason: "used" });
    expect(env.svc.users.getById(u.id)?.passwordHash).toBe("new");
  });

  it("expires after 24 h and rejects unknown tokens", () => {
    const u = env.svc.users.create({ username: "reset2", passwordHash: "old" });
    const { token } = env.svc.resets.create({ userId: u.id });
    env.clock.t += 24 * 3_600_000;
    expect(env.svc.resets.consume(token, "x")).toEqual({ ok: false, reason: "expired" });
    expect(env.svc.resets.consume("nope", "x")).toEqual({ ok: false, reason: "invalid" });
    expect(env.svc.users.getById(u.id)?.passwordHash).toBe("old");
  });

  it("a newer reset invalidates the older one", () => {
    const u = env.svc.users.create({ username: "reset3", passwordHash: "old" });
    const a = env.svc.resets.create({ userId: u.id });
    const b = env.svc.resets.create({ userId: u.id });
    expect(env.svc.resets.consume(a.token, "x").ok).toBe(false);
    expect(env.svc.resets.consume(b.token, "y").ok).toBe(true);
  });
});

describe("setup token", () => {
  let e2: ReturnType<typeof makeAuthEnv>;
  beforeEach(() => {
    e2 = makeAuthEnv();
  });
  afterEach(() => e2.cleanup());

  it("issues a token while no user exists; completing creates the first admin once", () => {
    const { setup } = e2.svc;
    expect(setup.isNeeded()).toBe(true);
    const token = setup.issueToken() ?? "";
    expect(token).toHaveLength(32);
    expect(setup.verifyToken(token)).toBe(true);
    expect(setup.verifyToken("wrong")).toBe(false);
    expect(
      JSON.stringify(e2.opened.sqlite.prepare("SELECT * FROM app_settings").all()),
    ).not.toContain(token);
    expect(
      code(() => setup.complete({ token: "wrong", username: "admin", passwordHash: "h" })),
    ).toBe("invalid_setup_token");
    const u = setup.complete({ token, username: "Admin", passwordHash: "h" });
    expect(u).toMatchObject({ username: "admin", isAdmin: true });
    expect(setup.isNeeded()).toBe(false);
    expect(setup.completedAt()).toBe(e2.clock.t);
    // single use, and refused once a user exists
    expect(code(() => setup.complete({ token, username: "admin2", passwordHash: "h" }))).toBe(
      "setup_complete",
    );
    expect(setup.verifyToken(token)).toBe(false);
    expect(setup.issueToken()).toBeNull();
  });

  it("a new token on every start replaces the old one", () => {
    const { setup } = e2.svc;
    const a = setup.issueToken() ?? "";
    const b = setup.issueToken() ?? "";
    expect(a).not.toBe(b);
    expect(setup.verifyToken(a)).toBe(false);
    expect(setup.verifyToken(b)).toBe(true);
  });

  it("without any issued token nothing verifies, and invalid username does not consume the token", () => {
    const { setup } = e2.svc;
    expect(setup.verifyToken("")).toBe(false);
    expect(code(() => setup.complete({ token: "", username: "admin", passwordHash: "h" }))).toBe(
      "invalid_setup_token",
    );
    const t = setup.issueToken() ?? "";
    expect(code(() => setup.complete({ token: t, username: "!", passwordHash: "h" }))).toBe(
      "invalid_username",
    );
    expect(setup.verifyToken(t)).toBe(true);
    expect(e2.svc.users.count()).toBe(0);
  });

  it("issueToken is null (and marks completion) when users already exist", () => {
    const { setup, users } = e2.svc;
    users.create({ username: "cli-made", passwordHash: "h", isAdmin: true });
    expect(setup.issueToken()).toBeNull();
    expect(setup.completedAt()).toBe(e2.clock.t);
  });
});
