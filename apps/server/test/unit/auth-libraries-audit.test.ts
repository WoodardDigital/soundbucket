import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AuthError } from "../../src/auth/errors.js";
import { normalizePrefix, prefixesOverlap, roleAtLeast } from "../../src/auth/libraries.js";
import { createAuthServices } from "../../src/auth/services.js";
import type { LibraryRole } from "../../src/db/schema.js";
import { createMetrics } from "../../src/metrics.js";
import { DAY, makeAuthEnv, TEST_SECRET_KEY } from "../helpers/auth-env.js";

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

describe("prefix handling", () => {
  it("normalises to a trailing slash", () => {
    expect(normalizePrefix("books")).toBe("books/");
    expect(normalizePrefix(" books/fiction/ ")).toBe("books/fiction/");
  });
  it("rejects empty, absolute, relative, odd and reserved prefixes", () => {
    for (const bad of [
      "",
      "  ",
      "/",
      "/books",
      "a//b",
      "a/../b",
      "./a",
      "a\\b",
      "a\u0000b",
      "_system/x",
      "_system",
    ]) {
      expect(code(() => normalizePrefix(bad))).toBe("invalid_prefix");
    }
  });
  it("overlap means one contains the other, not just a shared string start", () => {
    expect(prefixesOverlap("a/", "a/")).toBe(true);
    expect(prefixesOverlap("a/", "a/b/")).toBe(true);
    expect(prefixesOverlap("a/b/", "a/")).toBe(true);
    expect(prefixesOverlap("a/", "ab/")).toBe(false);
    expect(prefixesOverlap("books/", "music/")).toBe(false);
  });
  it("role ordering", () => {
    expect(roleAtLeast("library_admin", "listener")).toBe(true);
    expect(roleAtLeast("listener", "library_admin")).toBe(false);
    expect(roleAtLeast("listener", "listener")).toBe(true);
  });
});

describe("libraries", () => {
  it("CRUD with normalisation and unique names", () => {
    const { libraries } = env.svc;
    const l = libraries.create({ name: " Audiobooks ", kind: "book", prefix: "books" });
    expect(l).toMatchObject({ name: "Audiobooks", prefix: "books/", kind: "book" });
    expect(libraries.get(l.id)?.name).toBe("Audiobooks");
    expect(code(() => libraries.create({ name: "Audiobooks", kind: "music", prefix: "m" }))).toBe(
      "name_taken",
    );
    expect(code(() => libraries.create({ name: " ", kind: "music", prefix: "m" }))).toBe(
      "invalid_name",
    );
    env.clock.t += 5;
    const u = libraries.update(l.id, { name: "Books", prefix: "bk/x" });
    expect(u).toMatchObject({ name: "Books", prefix: "bk/x/", updatedAt: env.clock.t });
    expect(code(() => libraries.update("missing", { name: "x" }))).toBe("library_not_found");
    expect(libraries.list().map((x) => x.name)).toEqual(["Books"]);
    expect(libraries.delete(l.id)).toBe(true);
    expect(libraries.delete(l.id)).toBe(false);
  });

  it("refuses overlapping prefixes on create and update (but not against itself)", () => {
    const { libraries } = env.svc;
    const a = libraries.create({ name: "A", kind: "book", prefix: "media/books" });
    expect(
      code(() => libraries.create({ name: "B", kind: "book", prefix: "media/books/fiction" })),
    ).toBe("prefix_overlap");
    expect(code(() => libraries.create({ name: "B", kind: "book", prefix: "media" }))).toBe(
      "prefix_overlap",
    );
    const b = libraries.create({ name: "B", kind: "music", prefix: "media/music" });
    expect(code(() => libraries.update(b.id, { prefix: "media/books/x" }))).toBe("prefix_overlap");
    expect(libraries.update(a.id, { prefix: "media/books/" }).prefix).toBe("media/books/");
    expect(libraries.update(a.id, { prefix: "media/books/deeper" }).prefix).toBe(
      "media/books/deeper/",
    );
  });

  it("deleting a library cascades its grants", () => {
    const { libraries, users } = env.svc;
    const l = libraries.create({ name: "A", kind: "book", prefix: "a" });
    const u = users.create({ username: "grantee", passwordHash: "h" });
    libraries.setGrant({ libraryId: l.id, userId: u.id, role: "listener" });
    libraries.delete(l.id);
    expect(libraries.accessibleLibraryIds(u.id)).toEqual([]);
    expect(env.opened.sqlite.prepare("SELECT count(*) n FROM library_grants").get()).toEqual({
      n: 0,
    });
  });
});

describe("grants and authorization", () => {
  function setup() {
    const { users, libraries } = env.svc;
    const admin = users.create({ username: "root", passwordHash: "h", isAdmin: true });
    const alice = users.create({ username: "alice", passwordHash: "h" });
    const bob = users.create({ username: "bob", passwordHash: "h" });
    const books = libraries.create({ name: "Books", kind: "book", prefix: "books" });
    const music = libraries.create({ name: "Music", kind: "music", prefix: "music" });
    return { admin, alice, bob, books, music };
  }

  it("setGrant upserts and validates both sides; removeGrant removes", () => {
    const { libraries } = env.svc;
    const { admin, alice, books } = setup();
    const g = libraries.setGrant({
      libraryId: books.id,
      userId: alice.id,
      role: "listener",
      grantedBy: admin.id,
    });
    expect(g).toMatchObject({ role: "listener", canDownload: true, grantedBy: admin.id });
    const g2 = libraries.setGrant({
      libraryId: books.id,
      userId: alice.id,
      role: "library_admin",
      canDownload: false,
    });
    expect(g2).toMatchObject({ role: "library_admin", canDownload: false });
    expect(libraries.listGrants(books.id)).toHaveLength(1);
    expect(
      code(() => libraries.setGrant({ libraryId: "x", userId: alice.id, role: "listener" })),
    ).toBe("library_not_found");
    expect(
      code(() => libraries.setGrant({ libraryId: books.id, userId: "x", role: "listener" })),
    ).toBe("user_not_found");
    expect(
      code(() =>
        libraries.setGrant({
          libraryId: books.id,
          userId: alice.id,
          role: "owner" as unknown as LibraryRole,
        }),
      ),
    ).toBe("invalid_role");
    expect(libraries.removeGrant(books.id, alice.id)).toBe(true);
    expect(libraries.removeGrant(books.id, alice.id)).toBe(false);
    expect(libraries.getGrant(books.id, alice.id)).toBeUndefined();
  });

  it("accessibleLibraryIds: grants for users, everything for admins, nothing for disabled", () => {
    const { libraries, users } = env.svc;
    const { admin, alice, bob, books, music } = setup();
    libraries.setGrant({ libraryId: books.id, userId: alice.id, role: "listener" });
    expect(libraries.accessibleLibraryIds(alice.id)).toEqual([books.id]);
    expect(libraries.accessibleLibraryIds(bob.id)).toEqual([]);
    expect(libraries.accessibleLibraryIds(admin.id).sort()).toEqual([books.id, music.id].sort());
    expect(libraries.accessibleLibraryIds("unknown")).toEqual([]);
    users.disable(alice.id);
    expect(libraries.accessibleLibraryIds(alice.id)).toEqual([]);
    expect(libraries.roleFor(alice.id, books.id)).toBeNull();
  });

  it("roleFor / hasRole, including that listeners cannot act as library admins", () => {
    const { libraries } = env.svc;
    const { admin, alice, bob, books, music } = setup();
    libraries.setGrant({ libraryId: books.id, userId: alice.id, role: "listener" });
    libraries.setGrant({ libraryId: books.id, userId: bob.id, role: "library_admin" });
    expect(libraries.roleFor(alice.id, books.id)).toBe("listener");
    expect(libraries.hasRole(alice.id, books.id, "listener")).toBe(true);
    expect(libraries.hasRole(alice.id, books.id, "library_admin")).toBe(false);
    expect(libraries.hasRole(alice.id, music.id, "listener")).toBe(false);
    expect(libraries.hasRole(bob.id, books.id, "library_admin")).toBe(true);
    expect(libraries.hasRole(admin.id, music.id, "library_admin")).toBe(true);
    expect(libraries.roleFor(admin.id, "nonexistent")).toBeNull();
  });

  it("listAccessible gives roles and download flags", () => {
    const { libraries } = env.svc;
    const { admin, alice, books, music } = setup();
    libraries.setGrant({
      libraryId: music.id,
      userId: alice.id,
      role: "listener",
      canDownload: false,
    });
    libraries.setGrant({ libraryId: books.id, userId: alice.id, role: "library_admin" });
    const a = libraries.listAccessible(alice.id);
    expect(a.map((x) => [x.library.name, x.role, x.canDownload])).toEqual([
      ["Books", "library_admin", true],
      ["Music", "listener", false],
    ]);
    expect(libraries.listAccessible(admin.id).every((x) => x.role === "library_admin")).toBe(true);
  });
});

describe("audit", () => {
  it("appends, parses details, and pages newest-first with a cursor", () => {
    const { audit } = env.svc;
    for (let i = 0; i < 5; i++) {
      env.clock.t += 1000;
      audit.append({ action: "login.ok", actorUserId: "u1", ip: "1.1.1.1", details: { i } });
    }
    audit.append({ action: "logout", targetUserId: "u2" });
    const p1 = audit.list({ limit: 4 });
    expect(p1.events).toHaveLength(4);
    expect(p1.events[0]?.action).toBe("logout");
    expect(p1.events[1]?.details).toEqual({ i: 4 });
    expect(p1.nextBefore).not.toBeNull();
    const p2 = audit.list({ limit: 4, before: p1.nextBefore ?? 0 });
    expect(p2.events.map((e) => e.details?.i)).toEqual([1, 0]);
    expect(p2.nextBefore).toBeNull();
    expect(audit.list({ action: "logout" }).events).toHaveLength(1);
    expect(audit.list({ targetUserId: "u2" }).events).toHaveLength(1);
    expect(audit.list({ limit: 0 }).events).toHaveLength(1); // clamped to >= 1
  });

  it("survives deletion of the users it refers to (no FKs)", () => {
    const u = env.svc.users.create({ username: "ghost", passwordHash: "h" });
    env.svc.audit.append({ action: "user.create", actorUserId: u.id, targetUserId: u.id });
    env.opened.sqlite.prepare("DELETE FROM users WHERE id = ?").run(u.id);
    expect(env.svc.audit.list().events).toHaveLength(1);
  });

  it("prunes by age", () => {
    const { audit } = env.svc;
    audit.append({ action: "login.ok" });
    env.clock.t += 100 * DAY;
    audit.append({ action: "login.fail" });
    env.clock.t += 81 * DAY; // first is 181 days old, second 81
    expect(audit.prune(180)).toBe(1);
    expect(audit.list().events.map((e) => e.action)).toEqual(["login.fail"]);
    expect(audit.prune(180)).toBe(0);
  });
});

describe("housekeeping", () => {
  it("deletes expired rows only", () => {
    const { users, sessions, challenges, invites, resets, audit, housekeeping } = env.svc;
    const admin = users.create({ username: "root", passwordHash: "h", isAdmin: true });
    const u = users.create({ username: "hkuser", passwordHash: "h" });
    const keep = sessions.create({ userId: u.id, kind: "web" });
    env.clock.t += 40 * DAY; // before `keep` expires? idle 30d: it is expired
    const live = sessions.create({ userId: u.id, kind: "web" });
    const revoked = sessions.create({ userId: u.id, kind: "web" });
    sessions.revoke(revoked.session.id);
    challenges.create({ userId: u.id, kind: "web" });
    const staleInv = invites.create({ createdBy: admin.id, expiresInHours: 1 });
    const liveInv = invites.create({ createdBy: admin.id, expiresInHours: 1000 });
    resets.create({ userId: u.id });
    audit.append({ action: "login.ok" });

    env.clock.t += 2 * 3_600_000; // challenge (5 min) and staleInv (1 h) expired
    expect(housekeeping.run()).toEqual({
      sessions: 1,
      challenges: 1,
      invites: 1,
      resets: 0,
      auditEvents: 0,
    });
    expect(sessions.resolve(live.token)).not.toBeNull();
    expect(sessions.resolve(keep.token)).toBeNull();
    expect(invites.validate(staleInv.code).status).toBe("unknown");
    expect(invites.validate(liveInv.code).status).toBe("ok");

    env.clock.t += 2 * DAY; // revoked > 1 day ago; reset expired (24 h)
    const r = housekeeping.run();
    expect(r.sessions).toBe(1);
    expect(r.resets).toBe(1);
    env.clock.t += 200 * DAY;
    expect(housekeeping.run().auditEvents).toBe(1);
  });
});

describe("metrics", () => {
  it("collects sb_sessions_active from the DB and exposes auth counters", async () => {
    const metrics = createMetrics({ version: "t", dbPath: "/nonexistent" });
    const svc = createAuthServices({
      db: env.opened.db,
      now: () => env.clock.t,
      config: {
        secretKey: TEST_SECRET_KEY,
        auth: {
          requireTotp: "admins",
          sessionIdleDays: 30,
          sessionMaxDays: 90,
          inviteDefaultHours: 72,
          cookieSecure: false,
          auditRetentionDays: 180,
        },
      },
      metrics,
    });
    const u = svc.users.create({ username: "metr", passwordHash: "h" });
    svc.sessions.create({ userId: u.id, kind: "web" });
    svc.sessions.create({ userId: u.id, kind: "device" });
    metrics.authLogins.inc({ outcome: "ok" });
    metrics.authRateLimited.inc({ scope: "login" });
    const text = await metrics.registry.metrics();
    expect(text).toMatch(/^sb_sessions_active 2$/m);
    expect(text).toContain('sb_auth_logins_total{outcome="ok"} 1');
    expect(text).toContain('sb_auth_rate_limited_total{scope="login"} 1');
    env.clock.t += 31 * DAY;
    expect(await metrics.registry.metrics()).toMatch(/^sb_sessions_active 0$/m);
  });
});
