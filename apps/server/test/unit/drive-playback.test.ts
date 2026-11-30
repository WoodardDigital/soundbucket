import { sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type DriveMediaEnv, makeDriveMediaEnv } from "../helpers/drive-media-env.js";

const OK_PROBE = async () => ({
  ok: true as const,
  result: {
    durationMs: 60_000,
    bitrate: 32_000,
    codec: "mp3",
    sampleRate: 22_050,
    channels: 1,
    tags: {},
    chapters: [],
    attachedPicStream: null,
  },
});

const DATA = Buffer.from(Array.from({ length: 4000 }, (_, i) => i % 251));
let e: DriveMediaEnv;
let lib: string;
let alice: { account: { id: string }; cookie: string };
let url: string;
let key: string;

beforeEach(async () => {
  e = await makeDriveMediaEnv({ probeFile: OK_PROBE as never, blockBytes: 1000 });
  const root = e.fake.addFolder("Audio");
  const a = e.fake.addFolder("Author", { parents: [root.id] });
  const b = e.fake.addFolder("Book", { parents: [a.id] });
  e.fake.addFile("01.mp3", DATA, { parents: [b.id] });
  alice = await e.user("alice");
  const made = await e.library(alice, root);
  lib = made.id;
  await e.scans.idle();
  const item = e.opened.db.all<{ id: string }>(
    sql`SELECT id FROM items WHERE library_id = ${lib}`,
  )[0];
  const stream = await e.api.get(`/api/items/${item?.id}/stream`, { cookie: alice.cookie });
  expect(stream.statusCode).toBe(200);
  url = stream.json().files[0].url as string;
  key = `drive/${lib}/Author/Book/01.mp3`;
});
afterEach(async () => {
  await e.cleanup();
});

const get = (range?: string, who = alice) =>
  e.api.get(url, { cookie: who.cookie, headers: range ? { range } : {} });
const media = () => e.fake.mediaRequests().map((r) => r.range);

describe("proxied playback", () => {
  it("hands out same-origin proxy URLs, never a Google URL or token", async () => {
    expect(url).toMatch(/^\/api\/media\/items\//);
    expect(url).not.toMatch(/google|127\.0\.0\.1|ya29/);
  });

  it("serves ranges from upstream once, then from the block cache", async () => {
    const r1 = await get("bytes=1500-2499");
    expect(r1.statusCode).toBe(206);
    expect(r1.headers["content-range"]).toBe("bytes 1500-2499/4000");
    expect(r1.headers["accept-ranges"]).toBe("bytes");
    expect(r1.headers.etag).toMatch(/^"[0-9a-f]{32}"$/);
    expect(r1.rawPayload.equals(DATA.subarray(1500, 2500))).toBe(true);
    expect(media()).toEqual(["bytes=1000-2999"]); // blocks 1 and 2 in one coalesced request
    const r2 = await get("bytes=1500-2499");
    expect(r2.rawPayload.equals(DATA.subarray(1500, 2500))).toBe(true);
    expect(media().length).toBe(1);
    const r3 = await get("bytes=2500-3499"); // block 2 cached, block 3 missing
    expect(r3.rawPayload.equals(DATA.subarray(2500, 3500))).toBe(true);
    expect(media()).toEqual(["bytes=1000-2999", "bytes=3000-3999"]);
    expect(e.s3Calls).toEqual([]);
  });

  it("meters the bytes sent as stream_proxied for the listener, and never estimates Drive plays", async () => {
    const mine = () => e.usage.report().users.find((u) => u.userId === alice.account.id);
    const settled = async (n: number) => {
      for (let i = 0; i < 300 && mine()?.bySource.stream_proxied !== n; i++)
        await new Promise((r) => setTimeout(r, 10));
      return mine()?.bySource;
    };
    await get("bytes=1500-2499");
    expect(await settled(1000)).toMatchObject({ stream_proxied: 1000, download: 0 });
    await get();
    await get("bytes=9000-9999"); // 416: nothing sent
    expect(await settled(5000)).toMatchObject({ stream_proxied: 5000, stream_estimated: 0 });
    // Progress writes on a Drive item add no estimate: the bytes above are already exact.
    const item = e.opened.db.all<{ id: string }>(
      sql`SELECT id FROM items WHERE library_id = ${lib}`,
    )[0];
    const t = 1_800_000_000_000 - 3_600_000;
    for (const [positionMs, clientUpdatedAt] of [
      [0, t],
      [20_000, t + 15_000],
    ] as const) {
      const r = await e.api.put(
        `/api/progress/books/${item?.id}`,
        { positionMs, durationMs: 60_000, isFinished: false, clientUpdatedAt, deviceId: "d" },
        { cookie: alice.cookie },
      );
      expect(r.statusCode).toBe(200);
    }
    expect(mine()?.bySource.stream_estimated).toBe(0);
    // Counted for the requester only.
    const body = e.usage.report();
    expect(body.overall.bySource.stream_proxied).toBe(5000);
  });

  it("answers full, 416 and If-Range like the S3 proxy", async () => {
    const full = await get();
    expect(full.statusCode).toBe(200);
    expect(full.rawPayload.equals(DATA)).toBe(true);
    expect((await get("bytes=9000-9999")).statusCode).toBe(416);
    const stale = await e.api.get(url, {
      cookie: alice.cookie,
      headers: { range: "bytes=0-9", "if-range": '"not-the-etag"' },
    });
    expect(stale.statusCode).toBe(200);
    expect(stale.rawPayload.length).toBe(4000);
  });

  it("revalidates once per play start, not per range", async () => {
    const metaGets = () =>
      e.fake.requests.filter(
        (r) => r.method === "GET" && /\/files\/[^/]+$/.test(r.path) && !r.query.get("alt"),
      ).length;
    const before = metaGets();
    await get("bytes=0-99");
    await get("bytes=2000-2099");
    expect(metaGets() - before).toBe(1);
  });

  it("lets a grantee stream through the owner's credential, and tells them only 'unavailable' after a revoke", async () => {
    const bob = await e.user("bob");
    e.svc.libraries.setGrant({ libraryId: lib, userId: bob.account.id, role: "listener" });
    expect((await get("bytes=0-9", bob)).statusCode).toBe(206);
    e.fake.revokeAllRefreshTokens();
    e.fake.expireAccessTokens();
    e.runtime.reader.forgetFile(
      lib,
      [...e.fake.files.values()].find((f) => f.name === "01.mp3")?.id as string,
    );
    const owner = await get("bytes=3000-3009");
    expect(owner.statusCode).toBe(409);
    expect(owner.json().error.code).toBe("drive_needs_reconnect");
    const grantee = await get("bytes=3000-3009", bob);
    expect(grantee.statusCode).toBe(503);
    expect(grantee.json().error.code).toBe("library_unavailable");
    expect(grantee.body).not.toMatch(/reason|grant_revoked/);
  });
});

describe("Google quotas and failures", () => {
  it("recovers from rate limiting with backoff", async () => {
    e.fake.faults.push({
      match: /GET \/drive\/v3\/files\/.+/,
      status: 403,
      body: { error: { errors: [{ reason: "userRateLimitExceeded" }] } },
      times: 2,
    });
    const r = await get("bytes=0-99");
    expect(r.statusCode).toBe(206);
    expect(r.rawPayload.equals(DATA.subarray(0, 100))).toBe(true);
  });

  it("downloadQuotaExceeded is 503 and opens a per-file circuit", async () => {
    await get("bytes=0-99"); // revalidated and block 0 cached
    e.fake.faults.push({
      match: /GET \/drive\/v3\/files\/.+/,
      status: 403,
      body: { error: { errors: [{ reason: "downloadQuotaExceeded" }] } },
    });
    const r = await get("bytes=3000-3099");
    expect(r.statusCode).toBe(503);
    expect(r.json().error.code).toBe("drive_download_quota");
    const before = e.fake.requests.length;
    const again = await get("bytes=0-99"); // even a cached range: the file's circuit is open
    expect(again.statusCode).toBe(503);
    expect(e.fake.requests.length).toBe(before);
  });

  it("dailyLimitExceeded opens the credential circuit", async () => {
    await get("bytes=0-99");
    e.fake.faults.push({
      match: /GET \/drive\/v3\/files\/.+/,
      status: 403,
      body: { error: { errors: [{ reason: "dailyLimitExceeded" }] } },
    });
    const r = await get("bytes=3000-3099");
    expect(r.statusCode).toBe(503);
    expect(r.json().error.code).toBe("drive_rate_limited");
    const before = e.fake.requests.length;
    expect((await get("bytes=2000-2099")).statusCode).toBe(503);
    expect(e.fake.requests.length).toBe(before);
  });

  it("resumes a stream cut mid-body with the right Range", async () => {
    e.fake.cutMedia.push({ bytes: 300, times: 1 });
    const r = await get("bytes=0-2999");
    expect(r.statusCode).toBe(206);
    expect(r.rawPayload.equals(DATA.subarray(0, 3000))).toBe(true);
    expect(media()).toEqual(["bytes=0-2999", "bytes=300-2999"]);
  });
});

describe("limits", () => {
  it("answers 429 too_many_streams over the per-listener cap", async () => {
    const held = Array.from({ length: 6 }, () => e.limiter.acquire(alice.account.id));
    expect(held.every(Boolean)).toBe(true);
    const r = await get("bytes=0-9");
    expect(r.statusCode).toBe(429);
    expect(r.json().error.code).toBe("too_many_streams");
    expect(r.headers["retry-after"]).toBe("3");
    for (const h of held) h?.();
    expect((await get("bytes=0-9")).statusCode).toBe(206);
  });

  it("a cache hit takes no upstream slot; a miss over the library cap is 429", async () => {
    await get("bytes=0-99");
    const slots = Array.from({ length: 4 }, () => e.limiter.upstream(lib));
    expect(slots.every(Boolean)).toBe(true);
    expect((await get("bytes=0-99")).statusCode).toBe(206); // cached
    const miss = await get("bytes=3000-3099");
    expect(miss.statusCode).toBe(429);
    expect(miss.json().error.code).toBe("too_many_streams");
    for (const s of slots) s?.();
  });

  it("a client abort aborts upstream and frees every slot", async () => {
    e.fake.mediaDelayMs = 50;
    const ac = new AbortController();
    const out = await e.runtime
      .storageFor(lib)
      .getObject(key, { range: "bytes=0-3999", signal: ac.signal });
    expect(e.limiter.upstreamOpen(lib)).toBe(1);
    ac.abort();
    out.body.destroy();
    await new Promise((r) => setTimeout(r, 100));
    expect(e.limiter.upstreamOpen(lib)).toBe(0);
    expect(e.limiter.globalOpen).toBe(0);
  });
});
