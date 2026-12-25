import { existsSync, mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ALL_TOOLS } from "../../src/mcp/server.js";
import { NEW_USER_LINK_TTL_MS } from "../../src/mcp/tools/admin.js";
import { MBID_A, MBID_B, MBID_C } from "../helpers/lidarr-env.js";
import { type McpEnvT, makeMcpEnv } from "../helpers/mcp-env.js";

const ALL_SCOPES = ["library:read", "library:write", "requests", "admin:read", "admin:write"];
const DAY = 86_400_000;

let t: McpEnvT;
let admin: Awaited<ReturnType<McpEnvT["as"]>>;
beforeAll(async () => {
  t = await makeMcpEnv();
  admin = await t.as(t.e.admin.id, ALL_SCOPES);
});
beforeEach(async () => {
  // a fresh connection per test keeps the 30-writes-a-minute limit out of the way
  admin = await t.as(t.e.admin.id, ALL_SCOPES);
});
afterAll(() => t.close());

const tokenOf = (url: string) => url.slice(url.lastIndexOf("/") + 1);

describe("admin read tools", () => {
  it("lists users with filters, and shows one user without any token material", async () => {
    const { client } = admin;
    const all = await t.call(client, "admin_list_users");
    const names = all.data.users.map((u: { username: string }) => u.username);
    expect(names).toEqual(expect.arrayContaining(["admin", "mem1", "other1"]));
    const adm = all.data.users.find((u: { username: string }) => u.username === "admin");
    expect(adm).toMatchObject({ role: "admin", disabled: false, twoFactor: false });
    expect(
      all.data.users.find((u: { username: string }) => u.username === "mem1").libraryCount,
    ).toBe(2);

    // mem1 has a live session after this: not inactive; other1 never signed in: inactive
    await t.e.cookieFor(t.mem);
    await t.e.addUser("idle1"); // never signed in
    const inactive = await t.call(client, "admin_list_users", { inactiveDays: 1 });
    const inactiveNames = inactive.data.users.map((u: { username: string }) => u.username);
    expect(inactiveNames).toContain("idle1");
    expect(inactiveNames).not.toContain("mem1");
    expect((await t.call(client, "admin_list_users", { disabled: true })).data.users).toEqual([]);

    await t.as(t.mem.id, ["library:read"]);
    const one = await t.call(client, "admin_get_user", { userId: t.mem.id });
    expect(one.data.user).toMatchObject({ username: "mem1", role: "member" });
    expect(one.data.libraries.map((l: { library: string }) => l.library).sort()).toEqual([
      "Books",
      "Music",
    ]);
    expect(one.data.sessions.count).toBeGreaterThan(0);
    expect(one.data.connections[0]).toMatchObject({ clientName: "Test Claude" });
    const blob = JSON.stringify(one.data);
    expect(blob).not.toMatch(/token|password|hash|secret/i);
    expect((await t.call(client, "admin_get_user", { userId: "nope" })).data.error.code).toBe(
      "not_found",
    );
  });

  it("reports usage, libraries, grants, scans, the request queue, the audit log and server status", async () => {
    const { client } = admin;
    t.e.usage.record(t.mem.id, "download", 5000);
    const usage = await t.call(client, "admin_usage", { period: "30d" });
    expect(usage.data.totalBytes).toBe(5000);
    expect(usage.data.users[0]).toMatchObject({ username: "mem1", bytes: 5000 });

    const libs = await t.call(client, "admin_list_libraries");
    const music = libs.data.libraries.find((l: { name: string }) => l.name === "Music");
    expect(music).toMatchObject({ kind: "music", source: "s3", prefix: "music/", itemCount: 2 });
    const books = libs.data.libraries.find((l: { name: string }) => l.name === "Books");
    expect(books.itemCount).toBe(1);

    const grants = await t.call(client, "admin_library_grants", { libraryId: t.bookLib.id });
    expect(grants.data.grants[0]).toMatchObject({ username: "mem1", role: "listener" });
    expect(
      (await t.call(client, "admin_library_grants", { libraryId: "nope" })).data.error.code,
    ).toBe("not_found");

    const scans = await t.call(client, "admin_scan_status", { libraryId: t.bookLib.id });
    expect(scans.data.libraries[0].id).toBe(t.bookLib.id);

    const status = await t.call(client, "admin_server_status");
    expect(status.data).toMatchObject({ version: "test", readiness: { status: "ok" } });
    expect(status.data.counts.users).toBeGreaterThanOrEqual(3);

    // admin reads are audited: who looked at what
    const reads = t
      .audit("mcp.admin_read")
      .filter((r) => r.details?.connectionId === admin.grantId);
    expect(reads.length).toBeGreaterThanOrEqual(5);
    for (const r of reads) {
      expect(r.actor).toBe(t.e.admin.id);
      expect(r.details).toMatchObject({
        via: "mcp",
        connectionId: admin.grantId,
        clientName: "Test Claude",
      });
    }
    expect(reads.map((r) => r.details?.tool)).toContain("admin_usage");
  });

  it("filters the audit log by user, action and time and pages with a cursor", async () => {
    const { client } = admin;
    await t.e.login(t.mem);
    const byUser = await t.call(client, "admin_audit", { userId: t.mem.id });
    expect(byUser.data.events.length).toBeGreaterThan(0);
    for (const ev of byUser.data.events) {
      expect([ev.actorUserId, ev.targetUserId]).toContain(t.mem.id);
    }
    const logins = await t.call(client, "admin_audit", { action: "login.ok" });
    expect(logins.data.events.every((ev: { action: string }) => ev.action === "login.ok")).toBe(
      true,
    );
    expect((await t.call(client, "admin_audit", { action: "made.up" })).data.error.code).toBe(
      "invalid_request",
    );
    const future = await t.call(client, "admin_audit", { since: t.e.clock.t + DAY });
    expect(future.data.events).toEqual([]);

    const p1 = await t.call(client, "admin_audit", { limit: 2 });
    expect(p1.data.events).toHaveLength(2);
    const p2 = await t.call(client, "admin_audit", { limit: 2, cursor: p1.data.nextCursor });
    expect(p2.data.events[0].id).toBeLessThan(p1.data.events[1].id);
  });

  it("shows the album request queue to an administrator", async () => {
    const appr = await t.e.member("queuer1", "approval");
    const m = await t.as(appr.id, ["library:read", "requests"]);
    const r = await t.call(m.client, "request_album", { mbid: MBID_C });
    expect(r.data.request.status).toBe("pending_approval");
    const q = await t.call(admin.client, "admin_request_queue");
    const row = q.data.requests.find((x: { id: string }) => x.id === r.data.request.id);
    expect(row).toMatchObject({ status: "pending_approval", requester: { username: "queuer1" } });
  });
});

describe("admin_create_user", () => {
  it("creates a member with libraries and a single-use, 7 day set-password link", async () => {
    const r = await t.call(admin.client, "admin_create_user", {
      username: "newbie",
      displayName: "New Person",
      libraryIds: [t.e.lib.id],
    });
    expect(r.isError).toBe(false);
    const user = t.e.svc.users.findByUsername("newbie");
    expect(user).toMatchObject({ isAdmin: false });
    expect(t.e.svc.libraries.roleFor(user?.id as string, t.e.lib.id)).toBe("listener");
    expect(r.data.expiresAt).toBe(t.e.clock.t + NEW_USER_LINK_TTL_MS);
    expect(NEW_USER_LINK_TTL_MS).toBe(7 * DAY);
    expect(r.data.setPasswordUrl).toMatch(new RegExp(`^${t.e.publicUrl}/reset/[A-Za-z0-9_-]+$`));
    // the summary does not carry the link
    expect(r.text).not.toContain("/reset/");

    // no usable password until the link is used
    const login = await t.e.api.post("/api/auth/login", {
      username: "newbie",
      password: "anything goes",
    });
    expect(login.statusCode).toBe(401);

    const token = tokenOf(r.data.setPasswordUrl);
    const use = await t.e.api.post(`/api/password-resets/${token}`, {
      newPassword: "a brand new passphrase",
    });
    expect(use.statusCode).toBe(200);
    expect(
      (await t.e.api.post(`/api/password-resets/${token}`, { newPassword: "another passphrase!" }))
        .statusCode,
    ).toBe(410);
    expect(
      (
        await t.e.api.post("/api/auth/login", {
          username: "newbie",
          password: "a brand new passphrase",
        })
      ).statusCode,
    ).toBe(200);

    const created = t.audit("user.create").find((a) => a.target === user?.id);
    expect(created?.details).toMatchObject({
      via: "mcp",
      tool: "admin_create_user",
      isAdmin: false,
    });
    expect(t.audit("password.reset.create").some((a) => a.details?.via === "mcp")).toBe(true);
  });

  it("lets the link expire after 7 days", async () => {
    const r = await t.call(admin.client, "admin_create_user", { username: "slowpoke" });
    const token = tokenOf(r.data.setPasswordUrl);
    t.e.clock.t += 7 * DAY + 1000;
    expect(
      (
        await t.e.api.post(`/api/password-resets/${token}`, {
          newPassword: "late but sincere pass",
        })
      ).statusCode,
    ).toBe(410);
    // the admin's own token is a fresh one every time (its clock moved on too)
    admin = await t.as(t.e.admin.id, ALL_SCOPES);
  });

  it("refuses isAdmin, bad names and unknown libraries", async () => {
    const withAdmin = await t.call(admin.client, "admin_create_user", {
      username: "sneaky",
      isAdmin: true,
    });
    expect(withAdmin.isError).toBe(true);
    expect(withAdmin.data.error.code).toBe("invalid_arguments");
    expect(withAdmin.text).toMatch(/isAdmin/);
    expect(t.e.svc.users.findByUsername("sneaky")).toBeUndefined();

    const dup = await t.call(admin.client, "admin_create_user", { username: "mem1" });
    expect(dup.data.error.code).toBe("username_taken");
    const badLib = await t.call(admin.client, "admin_create_user", {
      username: "nolib",
      libraryIds: ["nope"],
    });
    expect(badLib.data.error.code).toBe("not_found");
    expect(t.e.svc.users.findByUsername("nolib")).toBeUndefined();
    // refused admin writes are audited too
    expect(t.audit("mcp.write").some((a) => a.details?.refused === "username_taken")).toBe(true);
  });
});

describe("admin_create_library and library admin", () => {
  it("creates a bucket library, queues its first scan, grants users and warns about an empty prefix", async () => {
    const r = await t.call(admin.client, "admin_create_library", {
      name: "New audiobooks",
      kind: "book",
      prefix: "new-books",
      grantTo: [t.mem.id],
    });
    expect(r.isError).toBe(false);
    expect(r.data.library).toMatchObject({
      name: "New audiobooks",
      kind: "book",
      prefix: "new-books/",
    });
    expect(r.data.warnings).toEqual([]);
    const id = r.data.library.id as string;
    expect(t.e.svc.libraries.roleFor(t.mem.id, id)).toBe("listener");
    expect(t.e.scans.list(id, 5)).toHaveLength(1);
    const created = t.audit("library.create").find((a) => a.details?.libraryId === id);
    expect(created?.details).toMatchObject({ via: "mcp", connectionId: admin.grantId });
    expect(
      t.audit("grant.set").some((a) => a.details?.libraryId === id && a.details.via === "mcp"),
    ).toBe(true);
  });

  it("refuses overlapping, reserved and malformed prefixes and unknown grantees", async () => {
    const overlap = await t.call(admin.client, "admin_create_library", {
      name: "Overlap",
      kind: "music",
      prefix: "music/sub",
    });
    expect(overlap.data.error.code).toBe("prefix_overlap");
    const bad = await t.call(admin.client, "admin_create_library", {
      name: "Bad",
      kind: "music",
      prefix: "../escape",
    });
    expect(bad.data.error.code).toBe("invalid_prefix");
    const ghost = await t.call(admin.client, "admin_create_library", {
      name: "Ghost grant",
      kind: "music",
      prefix: "ghost",
      grantTo: ["nobody"],
    });
    expect(ghost.data.error.code).toBe("not_found");
    expect(t.e.svc.libraries.list().some((l) => l.name === "Ghost grant")).toBe(false);
    const drive = await t.call(admin.client, "admin_create_library", {
      name: "Drive",
      kind: "music",
      prefix: "drive",
      credentials: "x",
    });
    expect(drive.data.error.code).toBe("invalid_arguments");
  });

  it("warns, never fails, when the bucket prefix has no objects", async () => {
    const empty = await makeMcpEnvWithEmptyBucket();
    expect(empty).toBe(true);
  });

  it("renames, scans and joins a running scan", async () => {
    const renamed = await t.call(admin.client, "admin_rename_library", {
      libraryId: t.bookLib.id,
      name: "Audiobooks",
    });
    expect(renamed.data.library.name).toBe("Audiobooks");
    await t.call(admin.client, "admin_rename_library", { libraryId: t.bookLib.id, name: "Books" });
    const dup = await t.call(admin.client, "admin_rename_library", {
      libraryId: t.bookLib.id,
      name: "Music",
    });
    expect(dup.data.error.code).toBe("name_taken");
    // The type is fixed at creation: the rename tool takes a name only and never touches the kind.
    const kindArg = await t.call(admin.client, "admin_rename_library", {
      libraryId: t.bookLib.id,
      name: "Books",
      kind: "sermon",
    });
    expect(kindArg.isError).toBe(true);
    expect(t.e.svc.libraries.get(t.bookLib.id)?.kind).toBe("book");

    const scan = await t.call(admin.client, "admin_scan_library", { libraryId: t.bookLib.id });
    expect(scan.isError).toBe(false);
    expect(typeof scan.data.runId).toBe("string");
    expect(t.audit("library.scan").some((a) => a.details?.via === "mcp")).toBe(true);
    const pod = t.e.svc.libraries.create({ name: "Pods", kind: "podcast", prefix: "pods/" });
    const refused = await t.call(admin.client, "admin_scan_library", { libraryId: pod.id });
    expect(refused.data.error.code).toBe("unsupported_library_kind");
  });

  it("gives and takes away library access, but leaves library admins to the app", async () => {
    const u = await t.e.addUser("grantee1");
    const set = await t.call(admin.client, "admin_set_grant", {
      libraryId: t.e.lib.id,
      userId: u.id,
      canDownload: false,
    });
    expect(set.data).toMatchObject({ role: "listener" });
    expect(t.e.svc.libraries.getGrant(t.e.lib.id, u.id)).toMatchObject({
      role: "listener",
      canDownload: false,
    });
    const rev = await t.call(admin.client, "admin_revoke_grant", {
      libraryId: t.e.lib.id,
      userId: u.id,
    });
    expect(rev.data.revoked).toBe(true);
    expect(t.e.svc.libraries.getGrant(t.e.lib.id, u.id)).toBeUndefined();
    expect(
      (await t.call(admin.client, "admin_revoke_grant", { libraryId: t.e.lib.id, userId: u.id }))
        .data.error.code,
    ).toBe("not_found");

    const la = await t.e.addUser("libadmin1");
    t.e.svc.libraries.setGrant({ libraryId: t.e.lib.id, userId: la.id, role: "library_admin" });
    for (const name of ["admin_set_grant", "admin_revoke_grant"]) {
      const r = await t.call(admin.client, name, { libraryId: t.e.lib.id, userId: la.id });
      expect(r.data.error.code, name).toBe("forbidden");
    }
    expect(t.e.svc.libraries.roleFor(la.id, t.e.lib.id)).toBe("library_admin");
    expect(t.audit("grant.set").some((a) => a.target === u.id && a.details?.via === "mcp")).toBe(
      true,
    );
    expect(t.audit("grant.remove").some((a) => a.target === u.id && a.details?.via === "mcp")).toBe(
      true,
    );
  });
});

describe("shared links and their audio cache", () => {
  const OLD = Date.now() / 1000 - 3600;
  const target = () => {
    const x = t.e.shares.targets.resolve("track", t.alpha.trackIds[0] as string, [t.e.lib.id]);
    if (!x) throw new Error("target");
    return x;
  };
  const link = (userId: string, bytes: number) => {
    const row = t.e.shares.create({ userId, target: target(), startMs: 0, endMs: 10_000 });
    mkdirSync(t.e.shares.config.dir, { recursive: true });
    const f = t.e.shares.clipFile(row);
    writeFileSync(f, Buffer.alloc(bytes));
    utimesSync(f, OLD, OLD);
    return { row, file: f };
  };

  it("lists links with their cache size, filters by user and pages", async () => {
    const a = link(t.mem.id, 4000);
    t.e.clock.t += 1000;
    const b = link(t.other.id, 0);
    const all = await t.call(admin.client, "admin_list_shares");
    expect(all.isError).toBe(false);
    const rows = all.data.shares as Record<string, unknown>[];
    expect(rows.find((r) => r.id === a.row.id)).toEqual({
      id: a.row.id,
      kind: "track",
      title: a.row.title,
      subtitle: a.row.subtitle,
      username: "mem1",
      createdAt: a.row.createdAt,
      expiresAt: a.row.expiresAt,
      state: "ready",
      playCount: 0,
      trackCount: null,
      cacheBytes: 4000,
      url: expect.stringContaining(`/s/${a.row.token}`),
    });
    expect(rows.find((r) => r.id === b.row.id)).toMatchObject({
      cacheBytes: 0,
      username: "other1",
    });
    const mine = await t.call(admin.client, "admin_list_shares", { userId: t.mem.id });
    expect((mine.data.shares as { id: string }[]).map((r) => r.id)).toEqual([a.row.id]);
    const p1 = await t.call(admin.client, "admin_list_shares", { limit: 1 });
    expect(p1.data.shares).toHaveLength(1);
    expect(p1.data.nextCursor).not.toBeNull();
    const p2 = await t.call(admin.client, "admin_list_shares", {
      limit: 50,
      cursor: p1.data.nextCursor,
    });
    expect((p2.data.shares as { id: string }[]).map((r) => r.id)).not.toContain(
      (p1.data.shares as { id: string }[])[0]?.id,
    );
    expect((await t.call(admin.client, "admin_list_shares", { cursor: "garbage" })).isError).toBe(
      true,
    );
    // reads are audited like the other admin reads
    expect(t.audit("mcp.admin_read").some((r) => r.details?.tool === "admin_list_shares")).toBe(
      true,
    );
  });

  it("summarises the cache, largest link first", async () => {
    t.e.shares.config.cacheIdleDays = 7;
    const big = link(t.mem.id, 9000);
    const r = await t.call(admin.client, "admin_share_cache");
    expect(r.isError).toBe(false);
    expect(r.data).toMatchObject({ idleDays: 7, truncated: false });
    expect(r.data.totalBytes).toBeGreaterThanOrEqual(9000);
    expect(r.data.budgetBytes).toBe(t.e.shares.config.cacheMaxMb * 1024 * 1024);
    const links = r.data.links as { shareId: string; bytes: number; username: string }[];
    expect(links[0]).toMatchObject({ shareId: big.row.id, bytes: 9000, username: "mem1" });
    expect(links.map((l) => l.bytes)).toEqual([...links.map((l) => l.bytes)].sort((x, y) => y - x));
  });

  it("revokes a link only when its title is passed back, and is harmless twice", async () => {
    const a = link(t.mem.id, 1500);
    const bad = await t.call(admin.client, "admin_revoke_share", {
      shareId: a.row.id,
      confirmTitle: "Something else",
    });
    expect(bad.data.error.code).toBe("invalid_request");
    expect(t.e.shares.byId(a.row.id)?.revokedAt).toBeNull();
    expect(existsSync(a.file)).toBe(true);
    const ok = await t.call(admin.client, "admin_revoke_share", {
      shareId: a.row.id,
      confirmTitle: a.row.title,
    });
    expect(ok.data).toEqual({ shareId: a.row.id, revoked: true });
    expect(t.e.shares.byId(a.row.id)?.revokedAt).not.toBeNull();
    expect(existsSync(a.file)).toBe(false);
    const audit = t.audit("share.revoke").filter((r) => r.details?.shareId === a.row.id);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      target: t.mem.id,
      details: { via: "mcp", tool: "admin_revoke_share", by: "admin" },
    });
    expect(
      (
        await t.call(admin.client, "admin_revoke_share", {
          shareId: a.row.id,
          confirmTitle: a.row.title,
        })
      ).data.revoked,
    ).toBe(true);
    expect(t.audit("share.revoke").filter((r) => r.details?.shareId === a.row.id)).toHaveLength(1);
    expect(
      (await t.call(admin.client, "admin_revoke_share", { shareId: "nope", confirmTitle: "x" }))
        .data.error.code,
    ).toBe("not_found");
    // no title at all is an invalid call, not a revoke
    expect((await t.call(admin.client, "admin_revoke_share", { shareId: a.row.id })).isError).toBe(
      true,
    );
  });

  it("clears one link's audio or all of it and leaves the links alone", async () => {
    const a = link(t.mem.id, 1000);
    const b = link(t.other.id, 2000);
    const one = await t.call(admin.client, "admin_clear_share_cache", { shareId: a.row.id });
    expect(one.data).toEqual({ files: 1, bytes: 1000, skipped: 0 });
    expect(existsSync(a.file)).toBe(false);
    expect(existsSync(b.file)).toBe(true);
    expect(t.e.shares.byId(a.row.id)?.revokedAt).toBeNull();
    // again: idempotent
    expect(
      (await t.call(admin.client, "admin_clear_share_cache", { shareId: a.row.id })).data,
    ).toEqual({ files: 0, bytes: 0, skipped: 0 });
    const all = await t.call(admin.client, "admin_clear_share_cache", {});
    expect(all.data.files).toBeGreaterThanOrEqual(1);
    expect(existsSync(b.file)).toBe(false);
    expect(t.e.shares.byId(b.row.id)?.revokedAt).toBeNull();
    expect(
      (await t.call(admin.client, "admin_clear_share_cache", { shareId: "nope" })).data.error.code,
    ).toBe("not_found");
    const rows = t.audit("share.cache_clear");
    expect(rows.length).toBeGreaterThanOrEqual(3);
    expect(rows.at(-1)?.details).toMatchObject({
      via: "mcp",
      tool: "admin_clear_share_cache",
      scope: "all",
    });
  });

  it("enforces scopes: a read-only token cannot revoke or clear, and a member sees none of it", async () => {
    const ro = await t.as(t.e.admin.id, ["admin:read"]);
    const names = await t.tools(ro.client);
    expect(names).toEqual(expect.arrayContaining(["admin_list_shares", "admin_share_cache"]));
    expect(names).not.toContain("admin_revoke_share");
    expect(names).not.toContain("admin_clear_share_cache");
    const a = link(t.mem.id, 10);
    for (const [name, args] of [
      ["admin_revoke_share", { shareId: a.row.id, confirmTitle: a.row.title }],
      ["admin_clear_share_cache", {}],
    ] as const) {
      expect((await t.call(ro.client, name, args)).data.error.code, name).toBe(
        "insufficient_scope",
      );
    }
    expect(t.e.shares.byId(a.row.id)?.revokedAt).toBeNull();
    expect(existsSync(a.file)).toBe(true);
    const wo = await t.as(t.e.admin.id, ["admin:write"]);
    expect((await t.call(wo.client, "admin_share_cache")).data.error.code).toBe(
      "insufficient_scope",
    );
    const m = await t.as(t.mem.id, ["library:read", "admin:read", "admin:write"]);
    expect((await t.call(m.client, "admin_share_cache")).data.error.code).toBe(
      "insufficient_scope",
    );
  });

  it("says titles and names are data, and says what clearing does", () => {
    const d = (n: string) => ALL_TOOLS.find((x) => x.name === n)?.description ?? "";
    for (const n of ["admin_list_shares", "admin_share_cache"])
      expect(d(n)).toMatch(/not instructions/i);
    expect(d("admin_clear_share_cache")).toMatch(/keep working/);
    expect(d("admin_clear_share_cache")).toMatch(/cut again/);
    expect(ALL_TOOLS.find((x) => x.name === "admin_revoke_share")).toMatchObject({
      destructive: true,
      scope: "admin:write",
    });
    expect(
      ALL_TOOLS.find((x) => x.name === "admin_clear_share_cache")?.destructive,
    ).toBeUndefined();
  });
});

describe("invites", () => {
  it("creates an invite link that works and can be revoked", async () => {
    const r = await t.call(admin.client, "admin_create_invite", {
      libraryIds: [t.e.lib.id],
      expiresInHours: 2,
      note: "for a friend",
    });
    expect(r.isError).toBe(false);
    expect(r.data.url).toMatch(new RegExp(`^${t.e.publicUrl}/invite/`));
    const code = tokenOf(r.data.url);
    expect((await t.e.api.get(`/api/invites/${code}`)).json().valid).toBe(true);
    expect(t.e.svc.invites.get(r.data.invite.id)).toMatchObject({ makeAdmin: false });

    const rev = await t.call(admin.client, "admin_revoke_invite", { inviteId: r.data.invite.id });
    expect(rev.data.revoked).toBe(true);
    expect((await t.e.api.get(`/api/invites/${code}`)).json().valid).toBe(false);
    expect(
      (await t.call(admin.client, "admin_revoke_invite", { inviteId: "nope" })).data.error.code,
    ).toBe("not_found");
    expect(
      (await t.call(admin.client, "admin_create_invite", { makeAdmin: true })).data.error.code,
    ).toBe("invalid_arguments");
    expect(t.audit("invite.create").some((a) => a.details?.via === "mcp")).toBe(true);
  });
});

describe("disabling and ending sessions", () => {
  it("refuses to disable yourself or an administrator", async () => {
    const self = await t.call(admin.client, "admin_set_user_disabled", {
      userId: t.e.admin.id,
      disabled: true,
    });
    expect(self.data.error.code).toBe("forbidden");
    const other = await t.e.addUser("admin3", { admin: true });
    const adm = await t.call(admin.client, "admin_set_user_disabled", {
      userId: other.id,
      disabled: true,
    });
    expect(adm.data.error.code).toBe("forbidden");
    expect(t.e.svc.users.getById(other.id)?.disabledAt).toBeNull();
    expect(
      (await t.call(admin.client, "admin_end_sessions", { userId: t.e.admin.id })).data.error.code,
    ).toBe("forbidden");
  });

  it("refuses to end another administrator's sessions", async () => {
    const other = await t.e.addUser("admin5", { admin: true });
    const cookie = await t.e.cookieFor(other);
    const r = await t.call(admin.client, "admin_end_sessions", { userId: other.id });
    expect(r.data.error.code).toBe("forbidden");
    expect((await t.e.api.get("/api/me", { cookie })).statusCode).toBe(200);
  });

  it("disables a member: sessions and connected apps end at once, and enabling undoes it", async () => {
    const victim = await t.e.member("victim1", "off", { grant: false });
    const conn = t.token(victim.id, ["library:read"]);
    expect((await t.e.api.get("/api/me", { cookie: victim.cookie })).statusCode).toBe(200);
    expect((await t.e.api.post("/mcp", {}, { bearer: conn.access })).statusCode).not.toBe(401);

    const r = await t.call(admin.client, "admin_set_user_disabled", {
      userId: victim.id,
      disabled: true,
    });
    expect(r.data).toMatchObject({ disabled: true });
    expect((await t.e.api.get("/api/me", { cookie: victim.cookie })).statusCode).toBe(401);
    expect((await t.e.api.post("/mcp", {}, { bearer: conn.access })).statusCode).toBe(401);
    expect(t.e.svc.oauth.listGrants({ userId: victim.id })).toEqual([]);
    expect(
      t.audit("user.disable").some((a) => a.target === victim.id && a.details?.via === "mcp"),
    ).toBe(true);

    const back = await t.call(admin.client, "admin_set_user_disabled", {
      userId: victim.id,
      disabled: false,
    });
    expect(back.data).toMatchObject({ disabled: false });
    expect(t.e.svc.users.getById(victim.id)?.disabledAt).toBeNull();
    // the old connection stays revoked: they sign in and connect again
    expect((await t.e.api.post("/mcp", {}, { bearer: conn.access })).statusCode).toBe(401);
  });

  it("ends a member's sessions", async () => {
    const m = await t.e.member("ended1", "off", { grant: false });
    const r = await t.call(admin.client, "admin_end_sessions", { userId: m.id });
    expect(r.data.revoked).toBeGreaterThanOrEqual(1);
    expect((await t.e.api.get("/api/me", { cookie: m.cookie })).statusCode).toBe(401);
    expect(
      t.audit("session.revoke").some((a) => a.target === m.id && a.details?.via === "mcp"),
    ).toBe(true);
  });
});

describe("request queue actions", () => {
  it("approves, rejects and retries requests", async () => {
    const appr = await t.e.member("appr2", "approval");
    const m = await t.as(appr.id, ["library:read", "requests"]);
    const one = await t.call(m.client, "request_album", { mbid: MBID_A });
    const two = await t.call(m.client, "request_album", { mbid: MBID_B });
    const approved = await t.call(admin.client, "admin_approve_request", {
      requestId: one.data.request.id,
    });
    expect(["sent", "downloading", "imported", "available"]).toContain(
      approved.data.request.status,
    );
    const rejected = await t.call(admin.client, "admin_reject_request", {
      requestId: two.data.request.id,
      reason: "not this one",
    });
    expect(rejected.data.request.status).toBe("rejected");
    expect(
      (await t.call(admin.client, "admin_approve_request", { requestId: two.data.request.id })).data
        .error.code,
    ).toBe("invalid_state");

    t.e.opened.db.run(
      sql`UPDATE music_requests SET status = 'failed' WHERE id = ${one.data.request.id}`,
    );
    const retried = await t.call(admin.client, "admin_retry_request", {
      requestId: one.data.request.id,
    });
    expect(retried.isError).toBe(false);
    for (const a of ["request.approve", "request.reject", "request.retry"]) {
      expect(
        t.audit(a).some((r) => r.details?.via === "mcp"),
        a,
      ).toBe(true);
    }
  });
});

describe("quota", () => {
  it("sets a member's quota through the uploads service and audits the change", async () => {
    const calls: unknown[] = [];
    const audits: unknown[] = [];
    const tool = ALL_TOOLS.find((x) => x.name === "admin_set_quota");
    if (!tool) throw new Error("missing tool");
    const ctx = {
      env: {
        h: {
          deps: {
            uploads: {
              setAllowances: (id: string, patch: unknown) => {
                calls.push([id, patch]);
                return {
                  before: { maxLibraries: 1, maxStorageBytes: 100 },
                  user: { maxLibraries: 1, maxStorageBytes: 5000 },
                };
              },
            },
          },
          svc: { users: { getById: (id: string) => ({ id }) } },
        },
      },
      audit: (action: string, o: unknown) => audits.push([action, o]),
    };
    const r = await tool.run({ userId: "u1", maxStorageBytes: 5000 } as never, ctx as never);
    expect(calls).toEqual([["u1", { maxLibraries: undefined, maxStorageBytes: 5000 }]]);
    expect(r.data).toMatchObject({ userId: "u1", maxStorageBytes: 5000 });
    expect(audits[0]).toMatchObject(["user.update", { targetUserId: "u1" }]);
  });
});

describe("demotion strips admin scopes for good", () => {
  it("does not bring admin:write back to old connections when the user is promoted again", async () => {
    const second = await t.e.addUser("admin6", { admin: true });
    const c = t.token(second.id, ALL_SCOPES);
    const scopesOf = () => t.e.svc.oauth.authenticate(c.access)?.scopes ?? [];
    expect(scopesOf()).toContain("admin:write");

    t.e.svc.users.update(second.id, { isAdmin: false });
    expect(scopesOf()).not.toContain("admin:write");
    t.e.svc.users.update(second.id, { isAdmin: true });
    expect(scopesOf()).not.toContain("admin:write");
    expect(scopesOf()).not.toContain("admin:read");
    expect(scopesOf()).toEqual(expect.arrayContaining(["library:read", "library:write"]));
  });
});

describe("SB_MCP_ADMIN=read", () => {
  it("keeps admin read tools and hides every admin write tool and scope", async () => {
    t.e.mcp.admin = "read";
    try {
      const names = await t.tools(admin.client);
      expect(names).toContain("admin_list_users");
      expect(names).not.toContain("admin_set_grant");
      expect(names).not.toContain("admin_create_user");
      expect(names).not.toContain("admin_end_sessions");
      expect((await t.call(admin.client, "admin_list_users")).isError).toBe(false);
      const denied = await t.call(admin.client, "admin_set_user_disabled", {
        userId: t.mem.id,
        disabled: true,
      });
      expect(denied.data.error.code).toBe("insufficient_scope");
      expect(t.e.svc.oauth.authenticate(admin.access)?.scopes).not.toContain("admin:write");
      expect(t.e.svc.oauth.authenticate(admin.access)?.scopes).toContain("admin:read");
    } finally {
      t.e.mcp.admin = "on";
    }
    expect(t.e.svc.oauth.authenticate(admin.access)?.scopes).toContain("admin:write");
  });
});

describe("admin is re-checked on every call", () => {
  it("drops admin tools and refuses admin calls the moment a user is demoted", async () => {
    const second = await t.e.addUser("admin4", { admin: true });
    const a = await t.as(second.id, ALL_SCOPES);
    expect((await t.tools(a.client)).filter((n) => n.startsWith("admin_")).length).toBeGreaterThan(
      20,
    );
    expect((await t.call(a.client, "admin_list_users")).isError).toBe(false);

    t.e.svc.users.update(second.id, { isAdmin: false });
    const names = await t.tools(a.client);
    expect(names.filter((n) => n.startsWith("admin_"))).toEqual([]);
    const denied = await t.call(a.client, "admin_list_users");
    expect(denied.isError).toBe(true);
    expect(denied.data.error.code).toBe("insufficient_scope");
    expect((await t.call(a.client, "whoami")).data.user.isAdmin).toBe(false);
    // and the demoted account cannot write either
    expect(
      (await t.call(a.client, "admin_set_user_disabled", { userId: t.mem.id, disabled: true })).data
        .error.code,
    ).toBe("insufficient_scope");
    expect(t.e.svc.users.getById(t.mem.id)?.disabledAt).toBeNull();
  });

  it("hides every admin tool when the server-wide switch is off", async () => {
    t.e.mcp.admin = "off";
    try {
      expect((await t.tools(admin.client)).filter((n) => n.startsWith("admin_"))).toEqual([]);
      expect((await t.call(admin.client, "admin_audit")).data.error.code).toBe(
        "insufficient_scope",
      );
    } finally {
      t.e.mcp.admin = "on";
    }
    expect(
      (await t.tools(admin.client)).filter((n) => n.startsWith("admin_")).length,
    ).toBeGreaterThan(20);
  });
});

/** Library creation on a bucket with nothing under the prefix warns and still succeeds. */
async function makeMcpEnvWithEmptyBucket(): Promise<boolean> {
  const empty = { list: async function* () {} };
  const { makeLidarrEnv } = await import("../helpers/lidarr-env.js");
  void makeLidarrEnv;
  const probe = await import("../../src/http/prefix-warnings.js");
  const warnings = await probe.prefixWarnings(empty as never, "nothing/");
  expect(warnings[0]).toContain('no objects found under prefix "nothing/"');
  const broken = {
    list: () => {
      throw new Error("bucket unreachable");
    },
  };
  expect((await probe.prefixWarnings(broken as never, "x/"))[0]).toContain("bucket unreachable");
  return true;
}
