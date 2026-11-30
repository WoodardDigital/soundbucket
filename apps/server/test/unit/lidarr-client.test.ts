import { Registry } from "prom-client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createLidarrClient,
  isWriteAllowed,
  type LidarrClient,
  LidarrError,
} from "../../src/lidarr/client.js";
import { createLidarrMetrics } from "../../src/lidarr/metrics.js";
import { FAKE_API_KEY, FakeLidarr } from "../fakes/lidarr.js";

let fake: FakeLidarr;
let client: LidarrClient;
const registry = new Registry();
const metrics = createLidarrMetrics(registry);

const make = (over: Partial<Parameters<typeof createLidarrClient>[0]> = {}) =>
  createLidarrClient({
    baseUrl: fake.url,
    apiKey: FAKE_API_KEY,
    timeoutMs: 1000,
    rootFolderPath: "/music",
    metrics,
    ...over,
  });

beforeEach(async () => {
  fake = await new FakeLidarr().start();
  fake.catalogue.push({
    mbid: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    title: "Alpha",
    artist: "Artist",
    year: 1999,
  });
  client = make();
});
afterEach(async () => {
  await fake.stop();
});

const code = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (err) {
    expect(err).toBeInstanceOf(LidarrError);
    return (err as LidarrError).code;
  }
  throw new Error("expected a LidarrError");
};

describe("LidarrClient", () => {
  it("sends the key in X-Api-Key only; the URL never carries it", async () => {
    await client.status();
    await client.lookupAlbums("alpha");
    await client.findAlbum("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
    for (const c of fake.calls) {
      expect(c.headers["x-api-key"]).toBe(FAKE_API_KEY);
      expect(c.headers.accept).toBe("application/json");
      expect(c.url).not.toContain(FAKE_API_KEY);
      expect(c.url).toMatch(/^\/api\/v1\//);
    }
  });

  it("parses lookups, drops unknown fields and keeps the raw object internally", async () => {
    const [a] = await client.lookupAlbums("alpha");
    expect(a).toMatchObject({
      mbid: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      title: "Alpha",
      albumType: "Album",
      year: 1999,
      artistName: "Artist",
      lidarrId: null,
    });
    expect(a?.coverUrl).toContain("coverartarchive.org");
    expect(a).not.toHaveProperty("overview");
    expect(a).not.toHaveProperty("ratings");
  });

  it("tolerates missing optional fields", async () => {
    fake.catalogue.push({
      mbid: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      title: "Bare",
      artist: "X",
      cover: null,
    });
    const r = await client.lookupAlbums("bare");
    expect(r[0]).toMatchObject({ year: null, secondaryTypes: [], coverUrl: null });
  });

  it("maps errors: 401, 5xx, malformed, unreachable", async () => {
    expect(await code(make({ apiKey: "wrong" }).status())).toBe("lidarr_auth");
    fake.script("GET /system/status", { kind: "status", code: 500 });
    expect(await code(client.status())).toBe("lidarr_error");
    fake.script("GET /system/status", { kind: "malformed" });
    expect(await code(client.status())).toBe("lidarr_bad_response");
    await fake.stop();
    expect(await code(client.status())).toBe("lidarr_unavailable");
    fake = await new FakeLidarr().start();
  });

  it("never puts Lidarr's error body in the error", async () => {
    fake.script("GET /system/status", { kind: "status", code: 500 });
    const err = await client.status().catch((e) => e as Error);
    expect(String((err as Error).message)).not.toContain("secret detail");
  });

  it("refuses redirects (a 3xx is an error and nothing is followed)", async () => {
    const other = await new FakeLidarr().start();
    fake.script("GET /system/status", {
      kind: "redirect",
      to: `${other.url}/api/v1/system/status`,
    });
    expect(await code(client.status())).toBe("lidarr_error");
    expect(other.calls).toHaveLength(0);
    await other.stop();
  });

  it("times out as lidarr_unavailable", async () => {
    fake.script("GET /system/status", { kind: "slow", ms: 400 });
    expect(await code(make({ timeoutMs: 100 }).status())).toBe("lidarr_unavailable");
  });

  it("caps the response at 2 MB", async () => {
    fake.script("GET /system/status", { kind: "oversize" });
    expect(await code(client.status())).toBe("lidarr_bad_response");
  });

  it("records metrics by call and outcome", async () => {
    await client.status();
    await code(make({ apiKey: "wrong" }).status());
    const text = await registry.metrics();
    expect(text).toContain('sb_lidarr_requests_total{call="status",outcome="ok"}');
    expect(text).toContain('sb_lidarr_requests_total{call="status",outcome="auth"}');
    expect(text).toContain("sb_lidarr_latency_seconds_bucket");
    expect(text).not.toContain(FAKE_API_KEY);
  });

  it("adds an album with its artist unmonitored and monitor none", async () => {
    const album = await client.lookupAlbum("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
    if (!album) throw new Error("no album");
    const id = await client.addAlbum(album);
    expect(id).toBeGreaterThan(0);
    const post = fake.calls.find((c) => c.method === "POST" && c.path === "/album");
    expect(post?.body).toMatchObject({
      monitored: true,
      addOptions: { searchForNewAlbum: true },
      artist: {
        qualityProfileId: 1,
        metadataProfileId: 1,
        rootFolderPath: "/music",
        monitored: false,
        monitorNewItems: "none",
        addOptions: { monitor: "none", searchForMissingAlbums: false },
      },
    });
  });

  it("resolves profile names, caches them for 10 minutes, and reports a missing name", async () => {
    let t = 0;
    const c = make({ qualityProfile: "Any", metadataProfile: "Standard", now: () => t });
    await c.resolveProfiles();
    await c.resolveProfiles();
    expect(fake.calls.filter((x) => x.path === "/qualityprofile")).toHaveLength(1);
    t += 11 * 60_000;
    await c.resolveProfiles();
    expect(fake.calls.filter((x) => x.path === "/qualityprofile")).toHaveLength(2);
    expect(await code(make({ qualityProfile: "Lossless" }).resolveProfiles())).toBe(
      "lidarr_misconfigured",
    );
  });

  it("monitors, searches, reads the queue and history", async () => {
    await client.monitorAlbum(7);
    await client.searchAlbum(7);
    fake.queue.push({
      albumId: 7,
      status: "downloading",
      trackedDownloadState: "downloading",
      size: 100,
      sizeleft: 25,
    });
    fake.history.set(7, [{ eventType: "grabbed", albumId: 7, date: "2026-01-01" }]);
    expect(await client.queue()).toEqual([
      { albumId: 7, status: "downloading", state: "downloading", size: 100, sizeLeft: 25 },
    ]);
    expect((await client.history(7))[0]?.eventType).toBe("grabbed");
    const cmd = fake.calls.find((c) => c.path === "/command");
    expect(cmd?.body).toEqual({ name: "AlbumSearch", albumIds: [7] });
  });

  it("builds URLs only from fixed paths, integer ids and encoded query values", async () => {
    await client.lookupAlbums("a&b=c/../../x?y#z");
    const call = fake.calls.at(-1);
    expect(call?.path).toBe("/album/lookup");
    expect(call?.query.term).toBe("a&b=c/../../x?y#z");
    expect(Object.keys(call?.query ?? {})).toEqual(["term"]);
    await expect(client.history(Number.NaN)).rejects.toBeInstanceOf(LidarrError);
    await expect(client.monitorAlbum(-1)).rejects.toBeInstanceOf(LidarrError);
    // Only the configured origin was ever contacted.
    expect(fake.calls.every((c) => c.url.startsWith("/api/v1/"))).toBe(true);
  });
});

describe("write allow-list (rule 4)", () => {
  it("allows exactly add album, monitor and AlbumSearch", () => {
    expect(isWriteAllowed("POST", "/album", {})).toBe(true);
    expect(isWriteAllowed("PUT", "/album/monitor", {})).toBe(true);
    expect(isWriteAllowed("POST", "/command", { name: "AlbumSearch" })).toBe(true);
    expect(isWriteAllowed("POST", "/command", { name: "RefreshArtist" })).toBe(false);
    expect(isWriteAllowed("DELETE", "/album/1", undefined)).toBe(false);
    expect(isWriteAllowed("PUT", "/artist/1", {})).toBe(false);
    expect(isWriteAllowed("PUT", "/album", {})).toBe(false);
    expect(isWriteAllowed("POST", "/rootfolder", {})).toBe(false);
    expect(isWriteAllowed("GET", "/anything", undefined)).toBe(true);
  });

  it("the client never sends anything else, and the fake saw only allowed writes", async () => {
    const album = await client.lookupAlbum("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
    if (album) await client.addAlbum(album);
    await client.monitorAlbum(1);
    await client.searchAlbum(1);
    for (const w of fake.writes()) {
      expect(isWriteAllowed(w.method, w.path, w.body)).toBe(true);
    }
  });
});
