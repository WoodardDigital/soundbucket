import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mapLidarrPaths } from "../../src/lidarr/paths.js";
import {
  ALBUM_A,
  type LidarrEnv,
  MBID_A,
  makeLidarrEnv,
  WEBHOOK_PASSWORD,
} from "../helpers/lidarr-env.js";
import { makeMediaEnv } from "../helpers/media-env.js";

const basic = (user: string, pass: string) =>
  `Basic ${Buffer.from(`${user}:${pass}`).toString("base64")}`;
const good = { authorization: basic("lidarr", WEBHOOK_PASSWORD) };

let e: LidarrEnv;
beforeEach(async () => {
  e = await makeLidarrEnv();
});
afterEach(() => e.close());

const hook = (body: unknown, headers: Record<string, string> = good, ip?: string) =>
  e.api.post("/api/hooks/lidarr", body, { headers, ip });
const importOf = (path: string) => ({ eventType: "Download", trackFiles: [{ path }] });
const runs = () => e.scans.list(e.lib.id, 200);

describe("webhook auth", () => {
  it("is public (no session, CSRF or Origin rules) and answers Test", async () => {
    expect(e.app.routeTable.find((r) => r.url === "/api/hooks/lidarr")?.public).toBe(true);
    const r = await hook({ eventType: "Test" });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ ok: true });
    expect(r.headers["cache-control"]).toBe("no-store");
  });

  it("401 with no detail for missing, wrong user, wrong password and a prefix of the password", async () => {
    const attempts: Record<string, string>[] = [
      {},
      { authorization: basic("lidarr", "wrong-password-wrong-password") },
      { authorization: basic("admin", WEBHOOK_PASSWORD) },
      { authorization: basic("lidarr", WEBHOOK_PASSWORD.slice(0, -1)) },
      { authorization: `Bearer ${WEBHOOK_PASSWORD}` },
      { authorization: "Basic !!!" },
    ];
    const bodies = new Set<string>();
    for (const h of attempts) {
      const r = await hook({ eventType: "Test" }, h);
      expect(r.statusCode).toBe(401);
      expect(r.headers["www-authenticate"]).toMatch(/^Basic/);
      bodies.add(r.body);
      expect(r.body).not.toContain(WEBHOOK_PASSWORD);
    }
    expect(bodies.size).toBe(1); // every failure looks the same
    expect(e.scanCalls).toHaveLength(0);
  });

  it("audits auth failures at most once a minute per address", async () => {
    for (let i = 0; i < 5; i++) await hook({}, {}, "10.9.9.9");
    const audits = () => e.auditActions().filter((a) => a === "lidarr.webhook_auth_failed");
    expect(audits()).toHaveLength(1);
    e.clock.t += 61_000;
    await hook({}, {}, "10.9.9.9");
    expect(audits()).toHaveLength(2);
  });

  it("rate limits to 60 a minute per IP", async () => {
    let last = 0;
    for (let i = 0; i < 61; i++)
      last = (await hook({ eventType: "Test" }, good, "10.1.1.1")).statusCode;
    expect(last).toBe(429);
    expect((await hook({ eventType: "Test" }, good, "10.1.1.2")).statusCode).toBe(200);
  });

  it("records the last webhook for the admin status", async () => {
    await hook({ eventType: "Test" });
    const st = (await e.api.get("/api/admin/lidarr", { cookie: e.admin.cookie })).json();
    expect(st.lastWebhook).toEqual({ at: e.clock.t, event: "Test" });
  });

  it("caps the body at 1 MB", async () => {
    const r = await hook({ eventType: "Test", pad: "x".repeat(1_100_000) });
    expect(r.statusCode).toBe(413);
  });
});

describe("webhook events", () => {
  it("Download triggers one scoped scan of the album folder and ignores nothing else", async () => {
    const r = await hook(importOf("/music/The Alphas/Alpha Record (2001)/01 - One.flac"));
    expect(r.statusCode).toBe(202);
    await e.scans.idle();
    expect(runs()).toHaveLength(1);
    expect(runs()[0]).toMatchObject({
      trigger: "lidarr",
      scope: ["The Alphas/Alpha Record (2001)/"],
    });
  });

  it("a burst of 50 imports in different folders runs one scoped run behind the running one", async () => {
    e.holdScans(true);
    for (let i = 0; i < 50; i++) {
      const r = await hook(importOf(`/music/Artist ${i}/Album/01.flac`));
      expect(r.statusCode).toBe(202);
    }
    expect(runs().length).toBeLessThanOrEqual(2);
    e.holdScans(false);
    await e.scans.idle();
    const scoped = runs().filter((x) => x.scope !== null);
    expect(scoped.length).toBe(runs().length);
    const folders = new Set(runs().flatMap((x) => x.scope ?? []));
    expect(folders.size).toBe(50);
    expect(runs().every((x) => x.trigger === "lidarr")).toBe(true);
  });

  it("more than MAX_SCOPES folders falls back to a whole-library run", async () => {
    e.holdScans(true);
    for (let i = 0; i < 70; i++) await hook(importOf(`/music/Artist ${i}/Album/01.flac`));
    e.holdScans(false);
    await e.scans.idle();
    expect(runs().some((x) => x.scope === null)).toBe(true);
    expect(runs().length).toBeLessThanOrEqual(2);
  });

  it("delete and rename events scan too; an artist delete scans the artist folder", async () => {
    await hook({ eventType: "ArtistDelete", artist: { path: "/music/Gone Artist" } });
    await e.scans.idle();
    expect(runs()[0]).toMatchObject({ scope: ["Gone Artist/"] });
    const r = await hook({ eventType: "Rename", trackFiles: [{ path: "/music/B/C/x.mp3" }] });
    expect(r.statusCode).toBe(202);
  });

  it("paths outside the root are ignored (200, no scan)", async () => {
    const r = await hook(importOf("/other/Artist/Album/01.flac"));
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ ignored: true });
    await e.scans.idle();
    expect(runs()).toHaveLength(0);
  });

  it("unknown event types answer 200 and do nothing", async () => {
    for (const eventType of ["HealthIssue", "ApplicationUpdate", "Surprise", undefined]) {
      const r = await hook({ eventType });
      expect(r.statusCode).toBe(200);
      expect(r.json()).toMatchObject({ ok: true });
    }
    await e.scans.idle();
    expect(runs()).toHaveLength(0);
  });

  it("Download matches by mbId even when the Lidarr id differs", async () => {
    const m = await e.member("mem2", "auto");
    await e.api.post("/api/requests", { mbid: MBID_A }, { cookie: m.cookie });
    const status = () => (e.rows()[0] as { status: string }).status;
    expect(status()).toBe("sent");
    const imp = await hook({
      eventType: "Download",
      album: { id: 4242, mbId: MBID_A },
      trackFiles: [{ path: "/music/The Alphas/Alpha Record (2001)/01.flac" }],
    });
    expect(imp.statusCode).toBe(202);
    expect(status()).toBe("imported");
  });

  it("Retag scans the folder of its single trackFile", async () => {
    await hook({
      eventType: "Retag",
      artist: { path: "/music/A" },
      trackFile: { path: "/music/A/B (2020)/01.flac" },
    });
    await e.scans.idle();
    expect(runs()[0]).toMatchObject({ scope: ["A/B (2020)/"] });
  });

  it("Grab moves a matching request to downloading; Download to imported", async () => {
    const m = await e.member("mem", "auto");
    const created = await e.api.post("/api/requests", { mbid: MBID_A }, { cookie: m.cookie });
    const id = created.json().request.id as string;
    const lidarrId = e.fake.held.get(MBID_A)?.id;
    const status = () => (e.rows()[0] as { status: string }).status;
    expect(status()).toBe("sent");
    // Lidarr 3.x shapes: Grab carries albums[], Download a single album; the MBID is `mbId`.
    await hook({ eventType: "Grab", albums: [{ id: lidarrId, mbId: MBID_A }] });
    expect(status()).toBe("downloading");
    await hook({ eventType: "DownloadFailure", albums: [{ id: lidarrId }] });
    expect(status()).toBe("downloading");
    expect((e.rows()[0] as { error: string }).error).toMatch(/failed download/);
    const imp = await hook({
      eventType: "Download",
      album: { id: lidarrId, mbId: MBID_A },
      trackFiles: [{ path: "/music/The Alphas/Alpha Record (2001)/01.flac" }],
    });
    expect(imp.statusCode).toBe(202);
    expect(status()).toBe("imported");
    // Matching: the next scan finds the album by MBID.
    e.seedInLibrary(ALBUM_A);
    await e.scans.idle();
    e.service().matchAvailable();
    expect(status()).toBe("available");
    expect(id).toBeTruthy();
  });
});

describe("follow-up scans", () => {
  const withRescans = async () => {
    await e.close();
    e = await makeLidarrEnv({ config: { rescanMinutes: [2, 5, 15] } });
  };
  const scopedRuns = () => runs().filter((x) => x.scope !== null);
  const step = async (ms: number) => {
    e.fireTimers(ms);
    await e.scans.idle();
  };

  it("an import scans the album again at each mark, then stops", async () => {
    await withRescans();
    await hook(importOf("/music/A/B (2020)/01.flac"));
    await e.scans.idle();
    expect(runs()).toHaveLength(1);
    e.fireTimers(119_999);
    await e.scans.idle();
    expect(runs()).toHaveLength(1);
    e.fireTimers(1);
    await e.scans.idle();
    expect(runs()).toHaveLength(2);
    await step(3 * 60_000);
    expect(runs()).toHaveLength(3);
    await step(10 * 60_000);
    expect(scopedRuns()).toHaveLength(4);
    expect(runs().every((x) => x.trigger === "lidarr" && x.scope?.[0] === "A/B (2020)/")).toBe(
      true,
    );
    expect(e.service().pendingRescans()).toBe(0);
    expect(e.pendingTimers()).toBe(0);
  });

  it("a second webhook for the same album restarts the schedule instead of doubling it", async () => {
    await withRescans();
    await hook(importOf("/music/A/B/01.flac"));
    e.fireTimers(60_000);
    await hook({ eventType: "Retag", trackFile: { path: "/music/A/B/02.flac" } });
    await e.scans.idle();
    expect(e.pendingTimers()).toBe(3);
    expect(e.service().pendingRescans()).toBe(1);
    // Marks now fall at 2, 5 and 15 minutes after the Retag, not after the import.
    await step(60_000);
    expect(scopedRuns()).toHaveLength(2);
    await step(60_000);
    await step(3 * 60_000);
    await step(10 * 60_000);
    expect(scopedRuns()).toHaveLength(2 + 3);
    expect(e.pendingTimers()).toBe(0);
  });

  it("rename schedules them too; deletes, paths outside the root and whole-library runs do not", async () => {
    await withRescans();
    await hook({ eventType: "Rename", renamedTrackFiles: [{ path: "/music/R/S/01.flac" }] });
    expect(e.pendingTimers()).toBe(3);
    await hook({ eventType: "AlbumDelete", artist: { path: "/music/Gone" } });
    await hook({ eventType: "ArtistDelete", artist: { path: "/music/Gone2" } });
    await hook(importOf("/other/X/Y/01.flac"));
    await hook(importOf("/music/root-file.flac"));
    expect(e.pendingTimers()).toBe(3);
    expect(e.service().pendingRescans()).toBe(1);
  });

  it("is off when rescanMinutes is empty (the helper default)", async () => {
    await hook(importOf("/music/A/B/01.flac"));
    await e.scans.idle();
    expect(e.pendingTimers()).toBe(0);
  });

  it("shutdown cancels pending follow-ups", async () => {
    await withRescans();
    await hook(importOf("/music/A/B/01.flac"));
    expect(e.pendingTimers()).toBe(3);
    e.service().cancelRescans();
    expect(e.pendingTimers()).toBe(0);
    expect(e.service().pendingRescans()).toBe(0);
  });
});

describe("path mapping", () => {
  const map = (p: string, kind: "file" | "folder" = "file") =>
    mapLidarrPaths("/music", [{ path: p, kind }]);

  it("maps a file to its parent folder, relative to the root", () => {
    expect(map("/music/A/B (2020)/01.flac").folders).toEqual(["A/B (2020)/"]);
  });
  it("maps a folder to itself, with or without a trailing slash", () => {
    expect(map("/music/A/", "folder").folders).toEqual(["A/"]);
    expect(map("/music/A", "folder").folders).toEqual(["A/"]);
  });
  it("tolerates a trailing slash on the root and doubled slashes", () => {
    expect(
      mapLidarrPaths("/music/", [{ path: "/music//A//B/x.mp3", kind: "file" }]).folders,
    ).toEqual(["A/B/"]);
  });
  it("prefixes the library subfolder when Lidarr's root is a folder inside the library", () => {
    const sub = (p: string, kind: "file" | "folder" = "file") =>
      mapLidarrPaths("/music", [{ path: p, kind }], "Lidarr/");
    expect(sub("/music/A/B (2020)/01.flac").folders).toEqual(["Lidarr/A/B (2020)/"]);
    expect(sub("/music/A", "folder").folders).toEqual(["Lidarr/A/"]);
    // A file directly in the root scopes to the subfolder, not the whole library.
    expect(sub("/music/x.mp3")).toMatchObject({ folders: ["Lidarr/"], wholeLibrary: false });
    expect(sub("/other/A/x.mp3").folders).toEqual([]);
  });
  it("ignores paths outside the root, including a sibling that shares the prefix", () => {
    expect(map("/other/A/x.mp3")).toMatchObject({
      folders: [],
      ignored: ["outside the root folder"],
    });
    expect(map("/music2/A/x.mp3").folders).toEqual([]);
    expect(map("/musi/A/x.mp3").folders).toEqual([]);
  });
  it("refuses .. segments", () => {
    expect(map("/music/../etc/x.mp3").folders).toEqual([]);
    expect(map("/music/A/../../x.mp3").ignored).toHaveLength(1);
    expect(map("/music/A/..", "folder").folders).toEqual([]);
  });
  it("keeps URL-encoded text literal (it is a file name, not an escape)", () => {
    expect(map("/music/A/%2e%2e/x.mp3").folders).toEqual(["A/%2e%2e/"]);
    expect(map("/music/A%20B/x.mp3").folders).toEqual(["A%20B/"]);
  });
  it("keeps unicode intact", () => {
    expect(map("/music/Björk/Homogénic (1997)/01 – Hunter.flac").folders).toEqual([
      "Björk/Homogénic (1997)/",
    ]);
    expect(map("/music/日本語/アルバム/曲.mp3").folders).toEqual(["日本語/アルバム/"]);
  });
  it("a file directly in the root means a whole-library scan", () => {
    expect(map("/music/loose.mp3")).toMatchObject({ folders: [], wholeLibrary: true });
  });
  it("de-duplicates folders and refuses control characters", () => {
    const r = mapLidarrPaths("/music", [
      { path: "/music/A/1.mp3", kind: "file" },
      { path: "/music/A/2.mp3", kind: "file" },
      { path: "/music/A\u0000/3.mp3", kind: "file" },
    ]);
    expect(r.folders).toEqual(["A/"]);
    expect(r.ignored).toHaveLength(1);
  });
  it("accepts Windows-style separators", () => {
    expect(
      mapLidarrPaths("/music", [{ path: "/music\\A\\B\\x.mp3", kind: "file" }]).folders,
    ).toEqual(["A/B/"]);
  });
});

describe("disabled", () => {
  it("every phase 7 route is 404 lidarr_disabled, config says enabled: false, nothing polls", async () => {
    const d = makeMediaEnv({
      makeLidarr: () => ({
        service: null,
        covers: null,
        metrics: { webhooks: { inc: () => undefined } as never },
      }),
    });
    const admin = await d.addUser("admin", { admin: true });
    const cookie = await d.cookieFor(admin);
    const cfg = await d.api.get("/api/requests/config", { cookie });
    expect(cfg.statusCode).toBe(200);
    expect(cfg.json()).toMatchObject({ enabled: false, canRequest: false });
    const routes: ["get" | "post", string][] = [
      ["get", "/api/requests/search?q=alpha"],
      ["get", "/api/requests/cover?u=x"],
      ["get", "/api/requests"],
      ["get", "/api/requests/abc"],
      ["post", "/api/requests"],
      ["post", "/api/requests/abc/approve"],
      ["post", "/api/requests/abc/reject"],
      ["post", "/api/requests/abc/cancel"],
      ["post", "/api/requests/abc/retry"],
      ["get", "/api/admin/lidarr"],
    ];
    for (const [m, url] of routes) {
      const r =
        m === "get" ? await d.api.get(url, { cookie }) : await d.api.post(url, {}, { cookie });
      expect(r.statusCode, url).toBe(404);
      expect(r.json().error.code, url).toBe("lidarr_disabled");
    }
    const hookRes = await d.api.post("/api/hooks/lidarr", { eventType: "Test" }, { headers: good });
    expect(hookRes.statusCode).toBe(404);
    expect(hookRes.json().error.code).toBe("lidarr_disabled");
    await d.cleanup();
  });

  it("the webhook is 404 without a password, even with Lidarr configured", async () => {
    const x = await makeLidarrEnv({ config: { webhookPassword: undefined } });
    const r = await x.api.post("/api/hooks/lidarr", { eventType: "Test" }, { headers: good });
    expect(r.statusCode).toBe(404);
    await x.close();
  });
});
