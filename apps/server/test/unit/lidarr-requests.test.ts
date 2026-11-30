import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ALBUM_A,
  type LidarrEnv,
  MBID_A,
  MBID_B,
  MBID_C,
  makeLidarrEnv,
} from "../helpers/lidarr-env.js";

let e: LidarrEnv;
beforeEach(async () => {
  e = await makeLidarrEnv();
});
afterEach(() => e.close());

const post = (cookie: string, mbid: string) => e.api.post("/api/requests", { mbid }, { cookie });
const albumPosts = () => e.fake.calls.filter((c) => c.method === "POST" && c.path === "/album");

describe("GET /api/requests/config and permissions", () => {
  it("reports the caller's mode, ability and remaining quota", async () => {
    const auto = await e.member("auto1", "auto");
    const off = await e.member("off1", "off");
    const noGrant = await e.member("nogrant", "auto", { grant: false });
    const a = await e.api.get("/api/requests/config", { cookie: auto.cookie });
    expect(a.json()).toMatchObject({
      enabled: true,
      canRequest: true,
      mode: "auto",
      remainingToday: 3,
      maxOpen: 5,
    });
    expect((await e.api.get("/api/requests/config", { cookie: off.cookie })).json()).toMatchObject({
      enabled: true,
      canRequest: false,
      mode: "off",
    });
    expect(
      (await e.api.get("/api/requests/config", { cookie: noGrant.cookie })).json().canRequest,
    ).toBe(false);
    const adm = (await e.api.get("/api/requests/config", { cookie: e.admin.cookie })).json();
    expect(adm).toMatchObject({
      canRequest: true,
      mode: "auto",
      remainingToday: null,
      canApprove: true,
    });
  });

  it("matrix: mode x grant x admin x library admin", async () => {
    const cases: [string, "off" | "approval" | "auto", boolean, string, number][] = [
      ["m1", "off", true, "listener", 403],
      ["m2", "approval", true, "listener", 201],
      ["m3", "auto", true, "listener", 201],
      ["m4", "auto", false, "listener", 403],
      ["m5", "approval", false, "listener", 403],
      ["m6", "off", true, "library_admin", 403],
    ];
    for (const [i, [name, mode, grant, role, want]] of cases.entries()) {
      const m = await e.member(name, mode, { grant, role: role as "listener" });
      // A distinct album per request keeps open-request limits out of the way.
      const mbid = `${(i + 16).toString(16).padStart(8, "0")}-0000-4000-8000-000000000000`;
      e.fake.catalogue.push({ mbid, title: `T ${name}`, artist: "Z", year: 2000 });
      const r = await post(m.cookie, mbid);
      expect(r.statusCode, name).toBe(want);
      if (want === 403) expect(r.json().error.code).toBe("requests_not_allowed");
      const s = await e.api.get("/api/requests/search?q=alpha", { cookie: m.cookie });
      expect(s.statusCode === 200, `${name} search`).toBe(want !== 403);
    }
    // Server admin: always auto, no grant row needed.
    expect((await post(e.admin.cookie, MBID_A)).statusCode).toBe(201);
  });

  it("an unauthenticated caller gets 401", async () => {
    expect((await e.api.get("/api/requests/config")).statusCode).toBe(401);
  });
});

describe("search", () => {
  it("maps results, drops other types, shows library and request state", async () => {
    e.fake.catalogue.push({
      mbid: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
      title: "Alpha Comp",
      artist: "Various",
      type: "Broadcast",
    });
    e.seedInLibrary(ALBUM_A);
    const m = await e.member("m", "auto");
    await post(m.cookie, MBID_B);
    const r = await e.api.get("/api/requests/search?q=a", { cookie: m.cookie });
    expect(r.statusCode).toBe(400); // q is 2 to 100 characters
    const res = await e.api.get("/api/requests/search?q=alpha", { cookie: m.cookie });
    expect(res.statusCode).toBe(200);
    const results = res.json().results as Record<string, unknown>[];
    expect(results.find((x) => x.title === "Alpha Comp")).toBeUndefined();
    const a = results.find((x) => x.mbid === MBID_A);
    expect(a).toMatchObject({
      title: "Alpha Record",
      artist: "The Alphas",
      year: 2001,
      type: "Album",
    });
    expect(typeof a?.inLibrary).toBe("string");
    expect(a?.cover).toMatch(/^\/api\/requests\/cover\?u=https%3A%2F%2Fcoverartarchive\.org%2F/);
    expect(a).not.toHaveProperty("overview");
    const b = (await e.api.get("/api/requests/search?q=beta", { cookie: m.cookie })).json()
      .results[0];
    expect(b.request).toMatchObject({ status: "sent" });
    const c = (await e.api.get("/api/requests/search?q=gamma", { cookie: m.cookie })).json()
      .results[0];
    expect(c.secondaryTypes).toEqual(["Live"]);
  });

  it("is rate limited to 20 a minute per user", async () => {
    const m = await e.member("m", "auto");
    let last = 200;
    for (let i = 0; i < 21; i++) {
      last = (await e.api.get("/api/requests/search?q=alpha", { cookie: m.cookie })).statusCode;
    }
    expect(last).toBe(429);
  });

  it("answers 503 lidarr_unavailable when Lidarr is down, without leaking anything", async () => {
    const m = await e.member("m", "auto");
    e.fake.script("GET /album/lookup", { kind: "status", code: 500 });
    const r = await e.api.get("/api/requests/search?q=alpha", { cookie: m.cookie });
    expect(r.statusCode).toBe(503);
    expect(r.json().error.code).toBe("lidarr_unavailable");
    expect(r.body).not.toContain("secret detail");
    // Browsing is unaffected.
    expect((await e.api.get("/api/libraries", { cookie: m.cookie })).statusCode).toBe(200);
  });
});

describe("create: auto flow", () => {
  it("adds the album to Lidarr (artist unmonitored) and marks the request sent", async () => {
    const m = await e.member("m", "auto");
    const r = await post(m.cookie, MBID_A);
    expect(r.statusCode).toBe(201);
    expect(r.json().request).toMatchObject({
      mbid: MBID_A,
      title: "Alpha Record",
      artist: "The Alphas",
      year: 2001,
      status: "sent",
      mine: true,
    });
    expect(r.json().request).not.toHaveProperty("requester"); // approvers only
    expect(albumPosts()).toHaveLength(1);
    // Add, then monitor and search explicitly: Lidarr 3.x skips its own search for a new artist.
    expect(e.fake.writes().map((w) => `${w.method} ${w.path}`)).toEqual([
      "POST /album",
      "PUT /album/monitor",
      "POST /command",
    ]);
    const add = albumPosts()[0]?.body as {
      artist: { monitored: boolean; addOptions: Record<string, unknown> };
    };
    expect(add.artist.monitored).toBe(false);
    expect(add.artist.addOptions).toMatchObject({
      monitor: "none",
      albumsToMonitor: [MBID_A],
      searchForMissingAlbums: false,
    });
    expect(e.fake.writes()[2]?.body).toMatchObject({ name: "AlbumSearch" });
    const row = e.rows()[0] as { lidarr_album_id: number; cover_url: string; sent_at: number };
    expect(row.lidarr_album_id).toBeGreaterThan(0);
    expect(row.cover_url).toBe(`https://coverartarchive.org/release/${MBID_A}/front.jpg`);
    expect(row.sent_at).toBeGreaterThan(0);
    expect(e.auditActions()).toContain("request.create");
  });

  it("rejects a malformed MBID and an unknown album", async () => {
    const m = await e.member("m", "auto");
    expect((await post(m.cookie, "nope")).statusCode).toBe(400);
    expect((await post(m.cookie, "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee")).statusCode).toBe(404);
  });

  it("409 already_in_library with the item id", async () => {
    const seeded = e.seedInLibrary(ALBUM_A);
    const m = await e.member("m", "auto");
    const r = await post(m.cookie, MBID_A);
    expect(r.statusCode).toBe(409);
    expect(r.json().error).toMatchObject({ code: "already_in_library", itemId: seeded.albumId });
    expect(e.rows()).toHaveLength(0);
  });

  it("503 and no row when Lidarr cannot be reached for the lookup", async () => {
    const m = await e.member("m", "auto");
    e.fake.script("GET /album/lookup", { kind: "status", code: 502 });
    const r = await post(m.cookie, MBID_A);
    expect(r.statusCode).toBe(503);
    expect(r.json().error.code).toBe("lidarr_unavailable");
    expect(e.rows()).toHaveLength(0);
  });

  it("album already in Lidarr: monitors and searches, never adds", async () => {
    e.fake.hold(ALBUM_A, { monitored: false, trackFileCount: 0 });
    const m = await e.member("m", "auto");
    const r = await post(m.cookie, MBID_A);
    expect(r.json().request.status).toBe("sent");
    expect(albumPosts()).toHaveLength(0);
    expect(e.fake.writes().map((w) => `${w.method} ${w.path}`)).toEqual([
      "PUT /album/monitor",
      "POST /command",
    ]);
    expect(e.fake.held.get(MBID_A)?.monitored).toBe(true);
  });

  it("album already complete in Lidarr: straight to imported and a scan", async () => {
    e.fake.hold(ALBUM_A, { trackFileCount: 10, totalTrackCount: 10 });
    const m = await e.member("m", "auto");
    const r = await post(m.cookie, MBID_A);
    expect(r.json().request.status).toBe("imported");
    expect(e.fake.writes()).toHaveLength(0);
    await e.scans.idle();
    expect(e.scanCalls.length).toBeGreaterThanOrEqual(1);
    const run = e.scans.list(e.lib.id, 1)[0];
    expect(run?.trigger).toBe("lidarr");
  });

  it("a send failure leaves the request failed with a sanitised error", async () => {
    const m = await e.member("m", "auto");
    e.fake.script("POST /album", { kind: "status", code: 500 });
    const r = await post(m.cookie, MBID_A);
    expect(r.statusCode).toBe(201);
    expect(r.json().request.status).toBe("failed");
    expect(r.body).not.toContain("secret detail");
    const row = e.rows()[0] as { error: string };
    expect(row.error).toBe("Lidarr answered HTTP 500");
    expect(e.auditActions()).toContain("request.send_failed");
  });
});

describe("create: approval flow, watchers, cancel, retry", () => {
  it("approval mode waits; a library admin approves; others cannot", async () => {
    const m = await e.member("m", "approval");
    const libAdmin = await e.member("la", "off", { role: "library_admin" });
    const other = await e.member("other", "auto");
    const r = await post(m.cookie, MBID_A);
    expect(r.json().request.status).toBe("pending_approval");
    expect(e.fake.writes()).toHaveLength(0);
    const id = r.json().request.id as string;
    expect(
      (await e.api.post(`/api/requests/${id}/approve`, {}, { cookie: m.cookie })).statusCode,
    ).toBe(403);
    expect(
      (await e.api.post(`/api/requests/${id}/approve`, {}, { cookie: other.cookie })).statusCode,
    ).toBe(403);
    const ok = await e.api.post(`/api/requests/${id}/approve`, {}, { cookie: libAdmin.cookie });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().request.status).toBe("sent");
    expect(albumPosts()).toHaveLength(1);
    // A second approve is a conflict, not a second add.
    expect(
      (await e.api.post(`/api/requests/${id}/approve`, {}, { cookie: libAdmin.cookie })).statusCode,
    ).toBe(409);
    expect(albumPosts()).toHaveLength(1);
    expect(e.auditActions()).toEqual(expect.arrayContaining(["request.create", "request.approve"]));
  });

  it("reject keeps a reason the requester sees", async () => {
    const m = await e.member("m", "approval");
    const id = (await post(m.cookie, MBID_A)).json().request.id as string;
    const rej = await e.api.post(
      `/api/requests/${id}/reject`,
      { reason: "already own it" },
      { cookie: e.admin.cookie },
    );
    expect(rej.json().request.status).toBe("rejected");
    const mine = await e.api.get(`/api/requests/${id}`, { cookie: m.cookie });
    expect(mine.json().request).toMatchObject({ status: "rejected", reason: "already own it" });
    expect(
      (await e.api.post(`/api/requests/${id}/reject`, {}, { cookie: e.admin.cookie })).statusCode,
    ).toBe(409);
    // The album is free to be requested again.
    expect((await post(m.cookie, MBID_A)).statusCode).toBe(201);
  });

  it("cancel: requester only while pending; approvers any time, never touching Lidarr", async () => {
    const m = await e.member("m", "approval");
    const auto = await e.member("auto", "auto");
    const p = (await post(m.cookie, MBID_A)).json().request.id as string;
    expect(
      (await e.api.post(`/api/requests/${p}/cancel`, {}, { cookie: m.cookie })).json().request
        .status,
    ).toBe("cancelled");
    const sent = (await post(auto.cookie, MBID_B)).json().request.id as string;
    const mine = await e.api.post(`/api/requests/${sent}/cancel`, {}, { cookie: auto.cookie });
    expect(mine.statusCode).toBe(403);
    const writesBefore = e.fake.writes().length;
    const adm = await e.api.post(`/api/requests/${sent}/cancel`, {}, { cookie: e.admin.cookie });
    expect(adm.json().request.status).toBe("cancelled");
    expect(e.fake.writes()).toHaveLength(writesBefore);
    expect(e.fake.calls.some((c) => c.method === "DELETE")).toBe(false);
    expect(
      (await e.api.post(`/api/requests/${sent}/cancel`, {}, { cookie: e.admin.cookie })).statusCode,
    ).toBe(409);
  });

  describe("delete", () => {
    const setStatus = (id: string, status: string) =>
      e.opened.sqlite.prepare("UPDATE music_requests SET status = ? WHERE id = ?").run(status, id);
    const watchers = () =>
      e.opened.sqlite.prepare("SELECT * FROM music_request_watchers").all() as unknown[];
    const del = (id: string, cookie: string) => e.api.delete(`/api/requests/${id}`, { cookie });

    it("the requester deletes their own pending or finished request", async () => {
      const m = await e.member("m", "approval");
      const id = (await post(m.cookie, MBID_A)).json().request.id as string;
      const r = await del(id, m.cookie);
      expect(r.statusCode).toBe(204);
      expect(e.rows()).toHaveLength(0);
      expect(e.auditActions()).toContain("request.delete");
      expect(e.svc.audit.list({ action: "request.delete" }).events[0]?.details).toMatchObject({
        requestId: id,
        status: "pending_approval",
      });
      for (const [i, status] of ["available", "rejected", "cancelled", "failed"].entries()) {
        const mbid = [MBID_A, MBID_B, MBID_C, MBID_A][i] as string;
        const a = await e.member(`a${i}`, "auto");
        const rid = (await post(a.cookie, mbid)).json().request.id as string;
        setStatus(rid, status);
        expect((await del(rid, a.cookie)).statusCode, status).toBe(204);
        expect((await e.api.get(`/api/requests/${rid}`, { cookie: a.cookie })).statusCode).toBe(
          404,
        );
      }
    });

    it("the requester cannot delete an in-flight request, but an approver can", async () => {
      const auto = await e.member("auto", "auto");
      const id = (await post(auto.cookie, MBID_B)).json().request.id as string;
      for (const status of ["sent", "downloading", "imported", "stalled"]) {
        setStatus(id, status);
        const r = await del(id, auto.cookie);
        expect(r.statusCode, status).toBe(403);
        expect(r.json().error.code).toBe("forbidden");
      }
      expect(e.rows()).toHaveLength(1);
      const writesBefore = e.fake.writes().length;
      const callsBefore = e.fake.calls.length;
      expect((await del(id, e.admin.cookie)).statusCode).toBe(204);
      expect(e.rows()).toHaveLength(0);
      expect(e.fake.writes()).toHaveLength(writesBefore);
      expect(e.fake.calls).toHaveLength(callsBefore);
      expect(e.fake.calls.some((c) => c.method === "DELETE")).toBe(false);
      expect((await del(id, e.admin.cookie)).statusCode).toBe(404);
    });

    it("another member or a watcher gets 404, and watcher rows go with the request", async () => {
      const a = await e.member("a", "auto");
      const b = await e.member("b", "auto");
      const c = await e.member("c", "auto");
      const id = (await post(a.cookie, MBID_A)).json().request.id as string;
      expect((await post(b.cookie, MBID_A)).json().joined).toBe(true);
      setStatus(id, "available");
      expect(watchers()).toHaveLength(1);
      expect((await del(id, c.cookie)).statusCode).toBe(404);
      expect((await del(id, b.cookie)).statusCode).toBe(404);
      expect(e.rows()).toHaveLength(1);
      expect((await del(id, a.cookie)).statusCode).toBe(204);
      expect(watchers()).toHaveLength(0);
    });
  });

  it("a second member asking for an open album becomes a watcher", async () => {
    const a = await e.member("a", "auto");
    const b = await e.member("b", "auto");
    const c = await e.member("c", "auto");
    const first = await post(a.cookie, MBID_A);
    const second = await post(b.cookie, MBID_A);
    expect(second.statusCode).toBe(200);
    expect(second.json()).toMatchObject({
      joined: true,
      request: { id: first.json().request.id, mine: false },
    });
    expect(e.rows()).toHaveLength(1);
    expect(albumPosts()).toHaveLength(1);
    const list = await e.api.get("/api/requests", { cookie: b.cookie });
    expect(list.json().requests).toHaveLength(1);
    expect(
      (await e.api.get(`/api/requests/${first.json().request.id}`, { cookie: b.cookie }))
        .statusCode,
    ).toBe(200);
    expect(
      (await e.api.get(`/api/requests/${first.json().request.id}`, { cookie: c.cookie }))
        .statusCode,
    ).toBe(404);
    expect((await e.api.get("/api/requests", { cookie: c.cookie })).json().requests).toHaveLength(
      0,
    );
  });

  it("duplicate concurrent POSTs create one row", async () => {
    const a = await e.member("a", "auto");
    const b = await e.member("b", "approval");
    const res = await Promise.all([
      post(a.cookie, MBID_A),
      post(b.cookie, MBID_A),
      post(a.cookie, MBID_A),
    ]);
    expect(res.map((r) => r.statusCode).sort()).toEqual([200, 200, 201]);
    expect(e.rows()).toHaveLength(1);
    expect(albumPosts()).toHaveLength(1);
  });

  it("retry after a send timeout does not add twice", async () => {
    const m = await e.member("m", "auto");
    // The add is executed by Lidarr, but the answer never arrives.
    e.fake.script("POST /album", { kind: "drop-after" });
    const r = await post(m.cookie, MBID_A);
    expect(r.json().request.status).toBe("failed");
    expect(albumPosts()).toHaveLength(1);
    expect(e.fake.held.has(MBID_A)).toBe(true);
    const id = r.json().request.id as string;
    expect(
      (await e.api.post(`/api/requests/${id}/retry`, {}, { cookie: m.cookie })).statusCode,
    ).toBe(403);
    const retry = await e.api.post(`/api/requests/${id}/retry`, {}, { cookie: e.admin.cookie });
    expect(retry.json().request.status).toBe("sent");
    expect(albumPosts()).toHaveLength(1);
    expect(e.fake.writes().map((w) => `${w.method} ${w.path}`)).toEqual([
      "POST /album",
      "PUT /album/monitor",
      "POST /command",
    ]);
    expect(e.auditActions()).toContain("request.retry");
  });

  it("retry of a request that is not failed or stalled is a conflict", async () => {
    const m = await e.member("m", "auto");
    const id = (await post(m.cookie, MBID_A)).json().request.id as string;
    expect(
      (await e.api.post(`/api/requests/${id}/retry`, {}, { cookie: e.admin.cookie })).statusCode,
    ).toBe(409);
  });
});

describe("quota and open limits", () => {
  it("429 request_quota after the daily limit; joins do not count; the window rolls", async () => {
    const m = await e.member("m", "auto");
    const other = await e.member("o", "auto");
    e.cfg.requestsPerDay = 2;
    await post(other.cookie, MBID_C);
    expect((await post(m.cookie, MBID_C)).statusCode).toBe(200); // join: free
    expect((await post(m.cookie, MBID_A)).statusCode).toBe(201);
    expect((await post(m.cookie, MBID_B)).statusCode).toBe(201);
    e.fake.catalogue.push({
      mbid: "ffffffff-ffff-4fff-8fff-ffffffffffff",
      title: "Fourth",
      artist: "F",
    });
    const over = await post(m.cookie, "ffffffff-ffff-4fff-8fff-ffffffffffff");
    expect(over.statusCode).toBe(429);
    expect(over.json().error.code).toBe("request_quota");
    expect(
      (await e.api.get("/api/requests/config", { cookie: m.cookie })).json().remainingToday,
    ).toBe(0);
    e.clock.t += 24 * 3_600_000 + 1;
    expect((await post(m.cookie, "ffffffff-ffff-4fff-8fff-ffffffffffff")).statusCode).toBe(201);
  });

  it("per-user override beats the default; admins are exempt", async () => {
    const m = await e.member("m", "auto");
    e.svc.users.update(m.id, { musicRequestsPerDay: 1 });
    expect((await post(m.cookie, MBID_A)).statusCode).toBe(201);
    expect((await post(m.cookie, MBID_B)).json().error.code).toBe("request_quota");
    e.cfg.requestsPerDay = 0;
    for (const mbid of [MBID_A, MBID_B, MBID_C]) {
      expect((await post(e.admin.cookie, mbid)).statusCode, mbid).toBeLessThan(300);
    }
  });

  it("429 too_many_open_requests", async () => {
    const m = await e.member("m", "auto");
    e.cfg.maxOpen = 1;
    e.cfg.requestsPerDay = 50;
    expect((await post(m.cookie, MBID_A)).statusCode).toBe(201);
    const r = await post(m.cookie, MBID_B);
    expect(r.statusCode).toBe(429);
    expect(r.json().error.code).toBe("too_many_open_requests");
  });

  it("checks the quota in the same transaction as the insert (concurrent POSTs)", async () => {
    const m = await e.member("m", "approval");
    e.cfg.requestsPerDay = 1;
    const res = await Promise.all([
      post(m.cookie, MBID_A),
      post(m.cookie, MBID_B),
      post(m.cookie, MBID_C),
    ]);
    expect(res.map((r) => r.statusCode).sort()).toEqual([201, 429, 429]);
    expect(e.rows()).toHaveLength(1);
  });
});

describe("listing", () => {
  it("approvers see everything with the requester; members see their own", async () => {
    const a = await e.member("alice", "approval");
    const b = await e.member("bob", "approval");
    await post(a.cookie, MBID_A);
    await post(b.cookie, MBID_B);
    const all = (await e.api.get("/api/requests", { cookie: e.admin.cookie })).json();
    expect(all.requests).toHaveLength(2);
    expect(all.requests[0].requester).toMatchObject({ username: "bob" }); // newest first
    expect(all.requests[0].mine).toBe(false);
    const mine = (await e.api.get("/api/requests?mine=1", { cookie: e.admin.cookie })).json();
    expect(mine.requests).toHaveLength(0);
    const own = (await e.api.get("/api/requests", { cookie: a.cookie })).json();
    expect(own.requests).toHaveLength(1);
    expect(own.requests[0]).not.toHaveProperty("requester");
    expect(own.requests[0]).not.toHaveProperty("error");
    const paged = (await e.api.get("/api/requests?limit=1", { cookie: e.admin.cookie })).json();
    expect(paged.nextCursor).toBeTruthy();
    const page2 = (
      await e.api.get(`/api/requests?limit=1&cursor=${paged.nextCursor}`, {
        cookie: e.admin.cookie,
      })
    ).json();
    expect(page2.requests).toHaveLength(1);
    expect(page2.nextCursor).toBeNull();
    const filtered = (
      await e.api.get("/api/requests?status=sent", { cookie: e.admin.cookie })
    ).json();
    expect(filtered.requests).toHaveLength(0);
  });

  it("the requester keeps access after being switched off", async () => {
    const m = await e.member("m", "auto");
    const id = (await post(m.cookie, MBID_A)).json().request.id as string;
    e.svc.users.update(m.id, { musicRequests: "off" });
    expect((await e.api.get(`/api/requests/${id}`, { cookie: m.cookie })).statusCode).toBe(200);
    expect((await post(m.cookie, MBID_B)).statusCode).toBe(403);
  });
});

describe("admin: user setting, invites, status", () => {
  it("PATCH /api/admin/users/:id sets the mode and per-day override, audited with old and new", async () => {
    const u = await e.addUser("target");
    const r = await e.api.patch(
      `/api/admin/users/${u.id}`,
      { musicRequests: "approval", musicRequestsPerDay: 4 },
      { cookie: e.admin.cookie },
    );
    expect(r.statusCode).toBe(200);
    expect(r.json().user).toMatchObject({ musicRequests: "approval", musicRequestsPerDay: 4 });
    const ev = e.svc.audit.list({ action: "user.music_requests" }).events[0];
    expect(ev?.details).toMatchObject({
      musicRequests: { from: "off", to: "approval" },
      musicRequestsPerDay: { from: null, to: 4 },
    });
    expect(
      (await e.api.get(`/api/admin/users/${u.id}`, { cookie: e.admin.cookie })).json().user,
    ).toMatchObject({
      musicRequests: "approval",
    });
    const bad = await e.api.patch(
      `/api/admin/users/${u.id}`,
      { musicRequests: "yes" },
      { cookie: e.admin.cookie },
    );
    expect(bad.statusCode).toBe(400);
    const back = await e.api.patch(
      `/api/admin/users/${u.id}`,
      { musicRequestsPerDay: null },
      { cookie: e.admin.cookie },
    );
    expect(back.json().user.musicRequestsPerDay).toBeNull();
  });

  it("only server admins may set it", async () => {
    const m = await e.member("m", "auto", { role: "library_admin" });
    const r = await e.api.patch(
      `/api/admin/users/${m.id}`,
      { musicRequests: "off" },
      { cookie: m.cookie },
    );
    expect(r.statusCode).toBe(403);
  });

  it("invites accept and list musicRequests", async () => {
    const created = await e.api.post(
      "/api/admin/invites",
      { musicRequests: "approval", musicRequestsPerDay: 2 },
      { cookie: e.admin.cookie },
    );
    expect(created.statusCode).toBe(201);
    expect(created.json()).toMatchObject({ musicRequests: "approval", musicRequestsPerDay: 2 });
    const list = (await e.api.get("/api/admin/invites", { cookie: e.admin.cookie })).json();
    expect(list.invites[0]).toMatchObject({ musicRequests: "approval", musicRequestsPerDay: 2 });
    const plain = await e.api.post("/api/admin/invites", {}, { cookie: e.admin.cookie });
    expect(plain.json()).toMatchObject({ musicRequests: "off", musicRequestsPerDay: null });
  });

  it("GET /api/admin/lidarr reports health for server admins only and never the key", async () => {
    const m = await e.member("m", "auto", { role: "library_admin" });
    expect((await e.api.get("/api/admin/lidarr", { cookie: m.cookie })).statusCode).toBe(403);
    const r = await e.api.get("/api/admin/lidarr", { cookie: e.admin.cookie });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({
      configured: true,
      reachable: true,
      version: "2.9.6.4552",
      rootFolderOk: true,
      qualityProfile: { name: "Any", ok: true },
      metadataProfile: { name: "Standard", ok: true },
      lastWebhook: null,
      openRequests: 0,
      pendingApproval: 0,
    });
    expect(r.body).not.toContain(e.fake.apiKey);
    e.cfg.rootFolder = "/elsewhere";
    expect(
      (await e.api.get("/api/admin/lidarr", { cookie: e.admin.cookie })).json().rootFolderOk,
    ).toBe(false);
    e.fake.apiKey = "rotated";
    const bad = (await e.api.get("/api/admin/lidarr", { cookie: e.admin.cookie })).json();
    expect(bad).toMatchObject({ reachable: false, error: "lidarr_auth" });
  });
});
