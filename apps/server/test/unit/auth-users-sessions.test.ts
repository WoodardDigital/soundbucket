import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AuthError } from "../../src/auth/errors.js";
import { DAY, makeAuthEnv } from "../helpers/auth-env.js";

let env: ReturnType<typeof makeAuthEnv>;
beforeEach(() => {
  env = makeAuthEnv();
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

describe("users", () => {
  it("creates users with lower-cased usernames and finds them case-insensitively", () => {
    const { users } = env.svc;
    const u = users.create({ username: " Alice.B ", passwordHash: "h", displayName: " Alice " });
    expect(u.username).toBe("alice.b");
    expect(u.displayName).toBe("Alice");
    expect(u.isAdmin).toBe(false);
    expect(users.findByUsername("ALICE.B")?.id).toBe(u.id);
    expect(users.findByUsername("nobody")).toBeUndefined();
    expect(users.getById(u.id)?.username).toBe("alice.b");
    expect(users.count()).toBe(1);
  });

  it("enforces the username rules", () => {
    const { users } = env.svc;
    for (const bad of ["ab", "a".repeat(33), "has space", "ünï", "a/b", "semi;colon", ""]) {
      expect(code(() => users.create({ username: bad, passwordHash: "h" }))).toBe(
        "invalid_username",
      );
    }
    for (const ok of ["abc", "a".repeat(32), "a.b_c-d", "007"]) {
      expect(() => users.create({ username: ok, passwordHash: "h" })).not.toThrow();
    }
  });

  it("rejects duplicates regardless of case", () => {
    const { users } = env.svc;
    users.create({ username: "alice", passwordHash: "h" });
    expect(code(() => users.create({ username: "ALICE", passwordHash: "h" }))).toBe(
      "username_taken",
    );
  });

  it("DB itself treats usernames case-insensitively (COLLATE NOCASE)", () => {
    env.svc.users.create({ username: "alice", passwordHash: "h" });
    const row = env.opened.sqlite
      .prepare("SELECT count(*) n FROM users WHERE username = 'ALICE'")
      .get();
    expect(row).toEqual({ n: 1 });
  });

  it("update changes profile fields", () => {
    const { users } = env.svc;
    const a = users.create({ username: "admin1", passwordHash: "h", isAdmin: true });
    users.create({ username: "admin2", passwordHash: "h", isAdmin: true });
    const u = users.update(a.id, { displayName: "Boss", isAdmin: false });
    expect(u).toMatchObject({ displayName: "Boss", isAdmin: false });
    expect(code(() => users.update("missing", { displayName: "x" }))).toBe("user_not_found");
  });

  it("last-active-admin guard blocks demote and disable, allows once another admin exists", () => {
    const { users } = env.svc;
    const a = users.create({ username: "admin1", passwordHash: "h", isAdmin: true });
    expect(code(() => users.update(a.id, { isAdmin: false }))).toBe("last_admin");
    expect(code(() => users.disable(a.id))).toBe("last_admin");
    const b = users.create({ username: "admin2", passwordHash: "h", isAdmin: true });
    users.disable(b.id);
    // b is disabled, so a is again the last ACTIVE admin
    expect(users.countActiveAdmins()).toBe(1);
    expect(code(() => users.update(a.id, { isAdmin: false }))).toBe("last_admin");
    users.enable(b.id);
    expect(users.update(a.id, { isAdmin: false }).isAdmin).toBe(false);
    // a normal user can always be disabled
    const c = users.create({ username: "carol", passwordHash: "h" });
    expect(users.disable(c.id).disabledAt).not.toBeNull();
  });

  it("disable revokes every session and enable restores login ability", () => {
    const { users, sessions } = env.svc;
    users.create({ username: "root", passwordHash: "h", isAdmin: true });
    const u = users.create({ username: "dave", passwordHash: "h" });
    const s1 = sessions.create({ userId: u.id, kind: "web" });
    const s2 = sessions.create({ userId: u.id, kind: "device", deviceName: "phone" });
    users.disable(u.id);
    expect(sessions.resolve(s1.token)).toBeNull();
    expect(sessions.resolve(s2.token)).toBeNull();
    expect(sessions.listForUser(u.id)).toEqual([]);
    users.enable(u.id);
    expect(sessions.resolve(s1.token)).toBeNull(); // revoked stays revoked
    expect(sessions.resolve(sessions.create({ userId: u.id, kind: "web" }).token)).not.toBeNull();
  });

  it("setPassword revokes all, others, or none", () => {
    const { users, sessions } = env.svc;
    const u = users.create({ username: "erin", passwordHash: "old" });
    const mk = () => sessions.create({ userId: u.id, kind: "web" });
    const [a, b] = [mk(), mk()];
    users.setPassword(u.id, "new1", { except: a.session.id });
    expect(sessions.resolve(a.token)).not.toBeNull();
    expect(sessions.resolve(b.token)).toBeNull();
    expect(users.getById(u.id)?.passwordHash).toBe("new1");
    users.setPassword(u.id, "new2", "none");
    expect(sessions.resolve(a.token)).not.toBeNull();
    users.setPassword(u.id, "new3", "all");
    expect(sessions.resolve(a.token)).toBeNull();
  });
});

describe("sessions", () => {
  const mkUser = () => env.svc.users.create({ username: "frank", passwordHash: "h" });

  it("stores only the token hash and returns the token once", () => {
    const u = mkUser();
    const { token, session } = env.svc.sessions.create({
      userId: u.id,
      kind: "web",
      ip: "1.1.1.1",
    });
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(session.tokenHash).not.toBe(token);
    expect(JSON.stringify(env.opened.sqlite.prepare("SELECT * FROM sessions").all())).not.toContain(
      token,
    );
    expect(env.svc.sessions.resolve(token)?.user.id).toBe(u.id);
    expect(env.svc.sessions.resolve("garbage")).toBeNull();
    expect(env.svc.sessions.resolve("")).toBeNull();
  });

  it("every login creates a new session id and token", () => {
    const u = mkUser();
    const a = env.svc.sessions.create({ userId: u.id, kind: "web" });
    const b = env.svc.sessions.create({ userId: u.id, kind: "web" });
    expect(a.token).not.toBe(b.token);
    expect(a.session.id).not.toBe(b.session.id);
  });

  it("expires after the idle window", () => {
    const u = mkUser();
    const { token } = env.svc.sessions.create({ userId: u.id, kind: "web" });
    env.clock.t += 30 * DAY - 1;
    expect(env.svc.sessions.resolve(token)).not.toBeNull(); // slides here
    env.clock.t += 30 * DAY - 1;
    expect(env.svc.sessions.resolve(token)).not.toBeNull();
    env.clock.t += 30 * DAY + 1;
    expect(env.svc.sessions.resolve(token)).toBeNull();
  });

  it("expires at the absolute limit even when always active; sliding is capped there", () => {
    const u = mkUser();
    const { token, session } = env.svc.sessions.create({ userId: u.id, kind: "device" });
    const start = env.clock.t;
    for (let day = 10; day < 90; day += 10) {
      env.clock.t = start + day * DAY;
      expect(env.svc.sessions.resolve(token)).not.toBeNull();
    }
    env.clock.t = start + 85 * DAY;
    const r = env.svc.sessions.resolve(token);
    expect(r?.session.idleExpiresAt).toBe(session.absoluteExpiresAt);
    env.clock.t = start + 90 * DAY;
    expect(env.svc.sessions.resolve(token)).toBeNull();
  });

  it("slides the idle expiry at most once per minute and updates ip with it", () => {
    const u = mkUser();
    const { token, session } = env.svc.sessions.create({
      userId: u.id,
      kind: "web",
      ip: "1.1.1.1",
    });
    const row = () => env.svc.sessions.get(session.id);
    env.clock.t += 30_000;
    env.svc.sessions.resolve(token, { ip: "2.2.2.2" });
    expect(row()).toMatchObject({ lastSeenAt: session.lastSeenAt, ip: "1.1.1.1" }); // throttled
    env.clock.t += 30_000; // 60 s since last_seen
    env.svc.sessions.resolve(token, { ip: "2.2.2.2" });
    const after = row();
    expect(after?.lastSeenAt).toBe(env.clock.t);
    expect(after?.ip).toBe("2.2.2.2");
    expect(after?.idleExpiresAt).toBe(env.clock.t + 30 * DAY);
    env.clock.t += 10_000;
    env.svc.sessions.resolve(token, { ip: "3.3.3.3" });
    expect(row()?.ip).toBe("2.2.2.2");
  });

  it("revokes one, own-only, others and all", () => {
    const { users, sessions } = env.svc;
    const u = mkUser();
    const v = users.create({ username: "grace", passwordHash: "h" });
    const [a, b, c] = [1, 2, 3].map(() => sessions.create({ userId: u.id, kind: "web" }));
    const other = sessions.create({ userId: v.id, kind: "web" });
    expect(sessions.revokeOwn(u.id, other.session.id)).toBe(false);
    expect(sessions.resolve(other.token)).not.toBeNull();
    expect(sessions.revokeOwn(u.id, a?.session.id ?? "")).toBe(true);
    expect(sessions.revokeOwn(u.id, a?.session.id ?? "")).toBe(false);
    expect(sessions.resolve(a?.token ?? "")).toBeNull();
    expect(sessions.revokeOthers(u.id, b?.session.id ?? "")).toBe(1);
    expect(sessions.resolve(b?.token ?? "")).not.toBeNull();
    expect(sessions.resolve(c?.token ?? "")).toBeNull();
    expect(sessions.revokeAll(u.id)).toBe(1);
    expect(sessions.resolve(b?.token ?? "")).toBeNull();
    expect(sessions.resolve(other.token)).not.toBeNull();
    expect(sessions.revoke(other.session.id)).toBe(true);
    expect(sessions.revoke(other.session.id)).toBe(false);
  });

  it("lists only live sessions and counts them", () => {
    const { sessions } = env.svc;
    const u = mkUser();
    const a = sessions.create({ userId: u.id, kind: "web", userAgent: "UA" });
    sessions.create({ userId: u.id, kind: "device", deviceName: "pixel" });
    sessions.revoke(a.session.id);
    const list = sessions.listForUser(u.id);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ kind: "device", deviceName: "pixel" });
    expect(sessions.countActive()).toBe(1);
    env.clock.t += 31 * DAY;
    expect(sessions.listForUser(u.id)).toEqual([]);
    expect(sessions.countActive()).toBe(0);
  });

  it("carries the mfa_pending flag", () => {
    const u = mkUser();
    const { token } = env.svc.sessions.create({ userId: u.id, kind: "web", mfaPending: true });
    expect(env.svc.sessions.resolve(token)?.session.mfaPending).toBe(true);
  });

  it("deleting a user cascades to sessions", () => {
    const u = mkUser();
    env.svc.sessions.create({ userId: u.id, kind: "web" });
    env.opened.sqlite.prepare("DELETE FROM users WHERE id = ?").run(u.id);
    expect(env.opened.sqlite.prepare("SELECT count(*) n FROM sessions").get()).toEqual({ n: 0 });
  });
});

describe("login challenges", () => {
  it("allows 5 attempts then reports exhausted, and deletes it", () => {
    const u = env.svc.users.create({ username: "heidi", passwordHash: "h" });
    const { token } = env.svc.challenges.create({ userId: u.id, kind: "web" });
    for (let i = 1; i <= 5; i++) {
      const r = env.svc.challenges.beginAttempt(token);
      expect(r).toMatchObject({ ok: true, attemptsLeft: 5 - i });
    }
    expect(env.svc.challenges.beginAttempt(token)).toEqual({ ok: false, reason: "exhausted" });
    expect(env.svc.challenges.beginAttempt(token)).toEqual({ ok: false, reason: "invalid" });
  });

  it("expires after 5 minutes", () => {
    const u = env.svc.users.create({ username: "ivan", passwordHash: "h" });
    const { token } = env.svc.challenges.create({ userId: u.id, kind: "device", deviceName: "tv" });
    env.clock.t += 5 * 60_000 - 1;
    const ok = env.svc.challenges.beginAttempt(token);
    expect(ok).toMatchObject({ ok: true });
    if (ok.ok)
      expect(ok.challenge).toMatchObject({ kind: "device", deviceName: "tv", userId: u.id });
    env.clock.t += 2;
    expect(env.svc.challenges.beginAttempt(token)).toEqual({ ok: false, reason: "expired" });
  });

  it("complete removes it; unknown tokens are invalid", () => {
    const u = env.svc.users.create({ username: "judy", passwordHash: "h" });
    const { token, challenge } = env.svc.challenges.create({ userId: u.id, kind: "web" });
    env.svc.challenges.complete(challenge.id);
    expect(env.svc.challenges.beginAttempt(token)).toEqual({ ok: false, reason: "invalid" });
    expect(env.svc.challenges.beginAttempt("nope")).toEqual({ ok: false, reason: "invalid" });
  });
});
