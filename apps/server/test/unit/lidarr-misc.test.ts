import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pino } from "pino";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Config, ConfigError, loadConfig, redactConfig } from "../../src/config.js";
import { REDACT_PATHS } from "../../src/lib/logger.js";
import {
  allowedCoverUrl,
  COVER_CACHE_ENTRIES,
  coverProxyPath,
  createCoverFetcher,
  MAX_COVER_BYTES,
} from "../../src/lidarr/covers.js";
import { ulid } from "../../src/lidarr/paths.js";
import type { Transport, TransportResponse } from "../../src/podcasts/safe-fetch.js";
import { FAKE_API_KEY } from "../fakes/lidarr.js";
import {
  ALBUM_A,
  type LidarrEnv,
  MBID_A,
  MBID_B,
  makeLidarrEnv,
  WEBHOOK_PASSWORD,
} from "../helpers/lidarr-env.js";

const base = {
  SB_S3_ENDPOINT: "http://localhost:9000",
  SB_S3_BUCKET: "media",
  SB_S3_ACCESS_KEY_ID: "AKID",
  SB_S3_SECRET_ACCESS_KEY: "SECRET",
  SB_SECRET_KEY: "insecure-test-key-do-not-use-in-prod-0123456789",
  SB_PUBLIC_URL: "http://localhost:8080",
};
const lidarrEnv = {
  ...base,
  SB_LIDARR_URL: "http://lidarr.local:8686",
  SB_LIDARR_API_KEY: FAKE_API_KEY,
  SB_LIDARR_LIBRARY_ID: "lib1",
  SB_LIDARR_ROOT_FOLDER: "/music/",
  SB_LIDARR_WEBHOOK_PASSWORD: WEBHOOK_PASSWORD,
};

describe("config", () => {
  it("is disabled by default and ignores stray settings with a warning", () => {
    const c = loadConfig(base);
    expect(c.lidarr).toMatchObject({
      enabled: false,
      timeoutMs: 15000,
      pollSeconds: 120,
      requestsPerDay: 10,
      maxOpen: 25,
      staleDays: 14,
    });
    expect(c.warnings).toEqual([]);
    const w = loadConfig({ ...base, SB_LIDARR_API_KEY: "x" });
    expect(w.lidarr.enabled).toBe(false);
    expect(w.warnings.join()).toContain("SB_LIDARR_URL is not set");
  });

  it("parses a full configuration", () => {
    const c = loadConfig({
      ...lidarrEnv,
      SB_LIDARR_URL: "https://lidarr.local/base/",
      SB_LIDARR_QUALITY_PROFILE: "Lossless",
      SB_LIDARR_TIMEOUT_MS: "20000",
      SB_LIDARR_REQUESTS_PER_DAY: "4",
      SB_LIDARR_MAX_OPEN: "7",
      SB_LIDARR_STALE_DAYS: "3",
      SB_LIDARR_POLL_SECONDS: "60",
    });
    expect(c.lidarr).toMatchObject({
      enabled: true,
      url: "https://lidarr.local/base",
      rootFolder: "/music",
      qualityProfile: "Lossless",
      timeoutMs: 20000,
      requestsPerDay: 4,
      maxOpen: 7,
      staleDays: 3,
      pollSeconds: 60,
      librarySubfolder: "",
    });
  });

  it("normalises the library subfolder", () => {
    for (const v of ["Lidarr", "/Lidarr/", "Lidarr//"])
      expect(
        loadConfig({ ...lidarrEnv, SB_LIDARR_LIBRARY_SUBFOLDER: v }).lidarr.librarySubfolder,
      ).toBe("Lidarr/");
    expect(
      loadConfig({ ...lidarrEnv, SB_LIDARR_LIBRARY_SUBFOLDER: "Req\\Albums" }).lidarr
        .librarySubfolder,
    ).toBe("Req/Albums/");
  });

  it("parses the follow-up scan minutes", () => {
    const m = (v?: string) =>
      loadConfig(v === undefined ? lidarrEnv : { ...lidarrEnv, SB_LIDARR_RESCAN_MINUTES: v }).lidarr
        .rescanMinutes;
    expect(m()).toEqual([2, 5, 15]);
    expect(m(" 1, 3 ,10 ")).toEqual([1, 3, 10]);
    for (const off of ["0", "off", "OFF", " off "]) expect(m(off)).toEqual([]);
    expect(loadConfig(base).lidarr.rescanMinutes).toEqual([2, 5, 15]);
  });

  it.each([
    [{ SB_LIDARR_RESCAN_MINUTES: "5,2" }, "SB_LIDARR_RESCAN_MINUTES"],
    [{ SB_LIDARR_RESCAN_MINUTES: "2,2" }, "SB_LIDARR_RESCAN_MINUTES"],
    [{ SB_LIDARR_RESCAN_MINUTES: "0,5" }, "SB_LIDARR_RESCAN_MINUTES"],
    [{ SB_LIDARR_RESCAN_MINUTES: "1441" }, "SB_LIDARR_RESCAN_MINUTES"],
    [{ SB_LIDARR_RESCAN_MINUTES: "1.5" }, "SB_LIDARR_RESCAN_MINUTES"],
    [{ SB_LIDARR_RESCAN_MINUTES: "2m" }, "SB_LIDARR_RESCAN_MINUTES"],
    [{ SB_LIDARR_RESCAN_MINUTES: "1,2,3,4,5,6,7" }, "SB_LIDARR_RESCAN_MINUTES"],
    [{ SB_LIDARR_API_KEY: undefined }, "SB_LIDARR_API_KEY"],
    [{ SB_LIDARR_LIBRARY_ID: undefined }, "SB_LIDARR_LIBRARY_ID"],
    [{ SB_LIDARR_ROOT_FOLDER: undefined }, "SB_LIDARR_ROOT_FOLDER"],
    [{ SB_LIDARR_ROOT_FOLDER: "music" }, "absolute path"],
    [{ SB_LIDARR_LIBRARY_SUBFOLDER: "a/../b" }, "SB_LIDARR_LIBRARY_SUBFOLDER"],
    [{ SB_LIDARR_LIBRARY_SUBFOLDER: "a//b" }, "SB_LIDARR_LIBRARY_SUBFOLDER"],
    [{ SB_LIDARR_LIBRARY_SUBFOLDER: "a/\u0001" }, "SB_LIDARR_LIBRARY_SUBFOLDER"],
    [{ SB_LIDARR_URL: "ftp://x" }, "http or https"],
    [{ SB_LIDARR_URL: "http://u:p@x" }, "credentials"],
    [{ SB_LIDARR_URL: "http://x/?a=1" }, "query"],
    [{ SB_LIDARR_URL: "nonsense" }, "valid URL"],
    [{ SB_LIDARR_WEBHOOK_PASSWORD: "short" }, "at least 24"],
  ])("refuses a bad configuration %#", (over, text) => {
    const env = { ...lidarrEnv, ...over } as Record<string, string | undefined>;
    for (const k of Object.keys(env)) if (env[k] === undefined) delete env[k];
    expect(() => loadConfig(env)).toThrow(ConfigError);
    try {
      loadConfig(env);
    } catch (err) {
      expect((err as Error).message).toContain(text);
    }
  });

  it("warns when the webhook password is unset", () => {
    const { SB_LIDARR_WEBHOOK_PASSWORD: _p, ...rest } = lidarrEnv;
    expect(loadConfig(rest).warnings.join()).toContain("webhook is off");
  });

  it("the config dump redacts the API key and the webhook password", () => {
    const dump = JSON.stringify(redactConfig(loadConfig(lidarrEnv) as Config));
    expect(dump).not.toContain(FAKE_API_KEY);
    expect(dump).not.toContain(WEBHOOK_PASSWORD);
    expect(dump).toContain("[redacted]");
    expect(dump).toContain("lidarr.local");
  });

  it("logger redaction covers the secret field names", () => {
    const lines: string[] = [];
    const log = pino(
      { redact: { paths: REDACT_PATHS, censor: "[redacted]" } },
      { write: (l: string) => void lines.push(l) },
    );
    log.info({ apiKey: "SENTINEL", lidarr: { apiKey: "SENTINEL", webhookPassword: "SENTINEL" } });
    log.info({ webhookPassword: "SENTINEL", headers: { "x-api-key": "SENTINEL" } });
    log.info({ req: { headers: { "x-api-key": "SENTINEL" } } });
    expect(lines.join()).not.toContain("SENTINEL");
  });
});

describe("ulid", () => {
  it("is 26 characters, unique and sortable by creation", () => {
    const a = Array.from({ length: 200 }, (_, i) => ulid(1_800_000_000_000 + Math.floor(i / 50)));
    expect(new Set(a).size).toBe(200);
    expect(a.every((x) => /^[0-9A-HJKMNP-TV-Z]{26}$/.test(x))).toBe(true);
    expect([...a].sort()).toEqual(a);
  });
});

describe("cover proxy", () => {
  it("allow-lists exact hosts, upgrades http, refuses everything else", () => {
    expect(allowedCoverUrl("http://coverartarchive.org/release/x/front.jpg")).toBe(
      "https://coverartarchive.org/release/x/front.jpg",
    );
    expect(allowedCoverUrl("https://archive.org/download/x/y.jpg")).toBe(
      "https://archive.org/download/x/y.jpg",
    );
    for (const bad of [
      "https://evil.example/x.jpg",
      "https://coverartarchive.org.evil.example/x.jpg",
      "https://sub.coverartarchive.org/x.jpg",
      "https://ia800000.us.archive.org/x.jpg",
      "https://user:pw@coverartarchive.org/x.jpg",
      "https://coverartarchive.org:8443/x.jpg",
      "https://127.0.0.1/x.jpg",
      "file:///etc/passwd",
      "javascript:alert(1)",
      "not a url",
      "",
    ]) {
      expect(allowedCoverUrl(bad), bad).toBeNull();
    }
    expect(allowedCoverUrl(null)).toBeNull();
    expect(coverProxyPath("https://evil.example/x.jpg")).toBeNull();
    expect(coverProxyPath("https://coverartarchive.org/a.jpg")).toBe(
      "/api/requests/cover?u=https%3A%2F%2Fcoverartarchive.org%2Fa.jpg",
    );
  });

  const reply = (
    status: number,
    headers: Record<string, string>,
    body: Buffer | string = "",
  ): TransportResponse => ({
    status,
    headers,
    body: Readable.from([Buffer.from(body)]),
  });
  const rig = (route: (host: string, n: number) => TransportResponse) => {
    const hosts: string[] = [];
    const transport: Transport = async (req) => {
      hosts.push(req.hostHeader);
      return route(req.hostHeader, hosts.length);
    };
    let t = 0;
    const fetcher = createCoverFetcher({
      userAgent: "test",
      transport,
      resolver: async () => [{ address: "93.184.216.34", family: 4 }],
      now: () => t,
    });
    return { fetcher, hosts, advance: (ms: number) => (t += ms) };
  };
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);

  it("fetches an allow-listed cover and serves it from the cache for 24 hours", async () => {
    const { fetcher, hosts, advance } = rig(() =>
      reply(200, { "content-type": "image/jpeg" }, jpeg),
    );
    const url = "https://coverartarchive.org/release/x/front.jpg";
    expect((await fetcher.get(url))?.body.equals(jpeg)).toBe(true);
    expect((await fetcher.get(url))?.contentType).toBe("image/jpeg");
    expect(hosts).toHaveLength(1);
    advance(24 * 3_600_000 + 1);
    await fetcher.get(url);
    expect(hosts).toHaveLength(2);
  });

  it("never fetches a host that is not on the list", async () => {
    const { fetcher, hosts } = rig(() => reply(200, { "content-type": "image/jpeg" }, jpeg));
    expect(await fetcher.get("https://evil.example/x.jpg")).toBeNull();
    expect(hosts).toHaveLength(0);
  });

  it("follows a redirect to *.archive.org but refuses one that leaves the list", async () => {
    const ok = rig((host) =>
      host === "coverartarchive.org"
        ? reply(307, { location: "https://ia800000.us.archive.org/img/x.jpg" })
        : reply(200, { "content-type": "image/png" }, jpeg),
    );
    expect((await ok.fetcher.get("https://coverartarchive.org/a.jpg"))?.contentType).toBe(
      "image/png",
    );
    expect(ok.hosts).toEqual(["coverartarchive.org", "ia800000.us.archive.org"]);
    const bad = rig(() => reply(302, { location: "https://evil.example/x.jpg" }));
    expect(await bad.fetcher.get("https://coverartarchive.org/a.jpg")).toBeNull();
    expect(bad.hosts).toEqual(["coverartarchive.org"]);
    const priv = rig(() => reply(302, { location: "https://10.0.0.5/x.jpg" }));
    expect(await priv.fetcher.get("https://coverartarchive.org/a.jpg")).toBeNull();
    expect(priv.hosts).toHaveLength(1);
  });

  it("refuses non-image types, empty bodies and bodies over 500 KB", async () => {
    const html = rig(() => reply(200, { "content-type": "text/html" }, "<html>"));
    expect(await html.fetcher.get("https://coverartarchive.org/a.jpg")).toBeNull();
    const svg = rig(() => reply(200, { "content-type": "image/svg+xml" }, "<svg/>"));
    expect(await svg.fetcher.get("https://coverartarchive.org/a.jpg")).toBeNull();
    const big = rig(() =>
      reply(200, { "content-type": "image/jpeg" }, Buffer.alloc(MAX_COVER_BYTES + 1)),
    );
    expect(await big.fetcher.get("https://coverartarchive.org/a.jpg")).toBeNull();
    const exact = rig(() =>
      reply(200, { "content-type": "image/webp" }, Buffer.alloc(MAX_COVER_BYTES, 1)),
    );
    expect((await exact.fetcher.get("https://coverartarchive.org/a.jpg"))?.body.length).toBe(
      MAX_COVER_BYTES,
    );
    const notFound = rig(() => reply(404, {}));
    expect(await notFound.fetcher.get("https://coverartarchive.org/a.jpg")).toBeNull();
  });

  it("keeps at most 200 entries (LRU)", async () => {
    const { fetcher } = rig(() => reply(200, { "content-type": "image/jpeg" }, jpeg));
    for (let i = 0; i < COVER_CACHE_ENTRIES + 5; i++)
      await fetcher.get(`https://coverartarchive.org/r/${i}.jpg`);
    expect(fetcher.size).toBe(COVER_CACHE_ENTRIES);
  });
});

describe("cover route", () => {
  let e: LidarrEnv;
  beforeEach(async () => {
    e = await makeLidarrEnv();
  });
  afterEach(() => e.close());

  it("serves nothing for a URL that is not allow-listed; needs permission", async () => {
    const m = await e.member("mem", "auto");
    const off = await e.member("offm", "off");
    const u = encodeURIComponent("https://evil.example/x.jpg");
    expect((await e.api.get(`/api/requests/cover?u=${u}`, { cookie: m.cookie })).statusCode).toBe(
      404,
    );
    expect((await e.api.get(`/api/requests/cover?u=${u}`, { cookie: off.cookie })).statusCode).toBe(
      404,
    );
    expect((await e.api.get(`/api/requests/cover?u=${u}`)).statusCode).toBe(401);
  });
});

describe("cover route caching", () => {
  let e: LidarrEnv;
  const art = Buffer.from("fake-jpeg-bytes");
  beforeEach(async () => {
    e = await makeLidarrEnv({
      covers: {
        size: 0,
        get: async (u) =>
          u === "https://coverartarchive.org/a.jpg"
            ? { contentType: "image/jpeg", body: art }
            : null,
      },
    });
  });
  afterEach(() => e.close());

  it("is private and cached for a day with an ETag (not immutable); errors stay no-store", async () => {
    const m = await e.member("mem", "auto");
    const u = encodeURIComponent("https://coverartarchive.org/a.jpg");
    const ok = await e.api.get(`/api/requests/cover?u=${u}`, { cookie: m.cookie });
    expect(ok.statusCode).toBe(200);
    expect(ok.rawPayload.equals(art)).toBe(true);
    expect(ok.headers["cache-control"]).toBe("private, max-age=86400");
    const etag = String(ok.headers.etag);
    expect(etag).toMatch(/^"[A-Za-z0-9_-]{32}"$/);
    const again = await e.api.get(`/api/requests/cover?u=${u}`, {
      cookie: m.cookie,
      headers: { "if-none-match": `W/${etag}` },
    });
    expect(again.statusCode).toBe(304);
    expect(again.headers["cache-control"]).toBe("private, max-age=86400");
    const missing = await e.api.get(
      `/api/requests/cover?u=${encodeURIComponent("https://coverartarchive.org/b.jpg")}`,
      { cookie: m.cookie },
    );
    expect(missing.statusCode).toBe(404);
    expect(missing.headers["cache-control"]).toBe("no-store");
    const anon = await e.api.get(`/api/requests/cover?u=${u}`);
    expect(anon.statusCode).toBe(401);
    expect(anon.headers["cache-control"]).toBe("no-store");
  });
});

describe("sentinel: secrets never leak", () => {
  let e: LidarrEnv;
  beforeEach(async () => {
    e = await makeLidarrEnv();
  });
  afterEach(() => e.close());

  it("runs every flow and finds neither secret in logs, metrics, audit rows or responses", async () => {
    const bodies: string[] = [];
    const seen = async <T extends { body: string; headers: unknown }>(p: Promise<T>) => {
      const r = await p;
      bodies.push(r.body, JSON.stringify(r.headers));
      return r;
    };
    const m = await e.member("mem", "approval");
    const auto = await e.member("autom", "auto");
    const g = (url: string, cookie: string) => seen(e.api.get(url, { cookie }));
    const p = (url: string, body: unknown, cookie: string) =>
      seen(e.api.post(url, body, { cookie }));

    await g("/api/requests/config", m.cookie);
    await g("/api/requests/search?q=alpha", m.cookie);
    const created = await p("/api/requests", { mbid: MBID_A }, m.cookie);
    const id = created.json().request.id as string;
    await p(`/api/requests/${id}/approve`, {}, e.admin.cookie);
    e.fake.script("POST /album", { kind: "status", code: 500 });
    await p("/api/requests", { mbid: MBID_B }, auto.cookie); // send failure
    await g("/api/requests", e.admin.cookie);
    await g("/api/admin/lidarr", e.admin.cookie);
    await g("/api/admin/users", e.admin.cookie);
    await g("/api/admin/invites", e.admin.cookie);
    e.fake.script("GET /album/lookup", { kind: "malformed" });
    await g("/api/requests/search?q=alpha", m.cookie);
    // Webhook: right and wrong credentials.
    const b64 = (s: string) => Buffer.from(s).toString("base64");
    await seen(
      e.api.post(
        "/api/hooks/lidarr",
        { eventType: "Test" },
        { headers: { authorization: `Basic ${b64(`lidarr:${WEBHOOK_PASSWORD}`)}` } },
      ),
    );
    await seen(
      e.api.post(
        "/api/hooks/lidarr",
        { eventType: "Test" },
        { headers: { authorization: `Basic ${b64(`lidarr:${WEBHOOK_PASSWORD}x`)}` } },
      ),
    );
    // Lidarr rejects our key.
    e.fake.apiKey = "rotated";
    await g("/api/admin/lidarr", e.admin.cookie);
    await g("/api/requests/search?q=alpha", m.cookie);
    e.fake.apiKey = FAKE_API_KEY;
    await e.service().pollOnce();
    e.seedInLibrary(ALBUM_A);
    e.service().matchAvailable();
    await e.scans.idle();

    const audit = JSON.stringify(e.opened.sqlite.prepare("SELECT * FROM audit_events").all());
    const metrics = await e.metrics.registry.metrics();
    const logs = JSON.stringify(e.logs) + e.serviceLogs.join("\n");
    const rows = JSON.stringify(e.rows());
    for (const [name, haystack] of Object.entries({
      audit,
      metrics,
      logs,
      rows,
      bodies: bodies.join("\n"),
    })) {
      for (const secret of [
        FAKE_API_KEY,
        WEBHOOK_PASSWORD,
        Buffer.from(`lidarr:${WEBHOOK_PASSWORD}`).toString("base64"),
      ]) {
        expect(haystack.includes(secret), `${name} leaks ${secret.slice(0, 12)}`).toBe(false);
      }
    }
    // Lidarr's raw error text never reaches a client either.
    expect(bodies.join("\n")).not.toContain("secret detail");
    expect(rows).not.toContain("secret detail");
    // Sanity: the flows really ran.
    expect(metrics).toContain("sb_lidarr_requests_total");
    expect(metrics).toContain("sb_music_requests{status=");
    expect(logs.length).toBeGreaterThan(10);
  });

  it("rule 4 across the suite's flows: every write is an allowed one", async () => {
    const m = await e.member("mem", "auto");
    e.fake.hold(ALBUM_A, { monitored: false });
    await e.api.post("/api/requests", { mbid: MBID_A }, { cookie: m.cookie });
    await e.api.post("/api/requests", { mbid: MBID_B }, { cookie: m.cookie });
    const ids = e.rows().map((r) => r.id as string);
    for (const id of ids)
      await e.api.post(`/api/requests/${id}/cancel`, {}, { cookie: e.admin.cookie });
    for (const w of e.fake.writes()) {
      const ok =
        (w.method === "POST" && w.path === "/album") ||
        (w.method === "PUT" && w.path === "/album/monitor") ||
        (w.method === "POST" &&
          w.path === "/command" &&
          (w.body as { name: string }).name === "AlbumSearch");
      expect(ok, `${w.method} ${w.path}`).toBe(true);
    }
  });

  it("no source file under src/lidarr builds a Lidarr URL from input other than path and query", () => {
    const dir = join(__dirname, "../../src/lidarr");
    const offenders: string[] = [];
    for (const f of readdirSync(dir)) {
      const text = readFileSync(join(dir, f), "utf8");
      // The only place a request URL is assembled is client.ts, from baseUrl + fixed path + query.
      if (f !== "client.ts" && /\bfetch\s*\(/.test(text))
        offenders.push(`${f}: fetch outside the client`);
      if (f === "client.ts") {
        const urls = text.match(/`\$\{o\.baseUrl\}[^`]*`/g) ?? [];
        expect(urls).toHaveLength(1);
        expect(urls[0]).toContain("/api/v1");
        expect(text).not.toMatch(/redirect:\s*"follow"/);
        expect(text).toContain('redirect: "manual"');
      }
    }
    expect(offenders).toEqual([]);
  });
});
