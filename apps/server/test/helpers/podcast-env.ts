import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { eq } from "drizzle-orm";
import { loadConfig } from "../../src/config.js";
import { users } from "../../src/db/schema.js";
import { createSilentLogger } from "../../src/lib/logger.js";
import { createPodcasts, type PodcastsDeps } from "../../src/podcasts/index.js";
import type { Resolver, Transport, TransportRequest } from "../../src/podcasts/safe-fetch.js";
import { ReadOnlyViolationError } from "../../src/storage/s3.js";
import { makeMediaEnv } from "./media-env.js";

// --- fixtures made with the local ffmpeg (nothing binary is committed) -------------------------

function ffmpeg(args: string[]): void {
  const r = spawnSync("ffmpeg", ["-v", "error", "-y", "-nostdin", ...args], { timeout: 120_000 });
  if (r.status !== 0) throw new Error(`ffmpeg failed: ${r.stderr?.toString()}`);
}

export interface PodcastFixtures {
  /** ~3 s of silence as mp3. */
  mp3: Buffer;
  /** A second, different mp3. */
  mp3b: Buffer;
  /** mp4 with an AAC audio track and a tiny video track. */
  mp4Aac: Buffer;
  /** mp4 with AC-3 audio and a tiny video track. */
  mp4Ac3: Buffer;
  jpg: Buffer;
  png: Buffer;
  /** A small solid WebP (what megaphone-style CDNs serve for cover art). */
  webp: Buffer;
}

export function makePodcastFixtures(dir = mkdtempSync(join(tmpdir(), "sb-pfx-"))): PodcastFixtures {
  mkdirSync(dir, { recursive: true });
  const f = (n: string) => join(dir, n);
  const read = (n: string) => readFileSync(f(n));
  const silence = ["-f", "lavfi", "-i", "anullsrc=r=44100:cl=mono", "-t", "3"];
  ffmpeg([...silence, "-c:a", "libmp3lame", "-b:a", "32k", f("a.mp3")]);
  ffmpeg([
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=330:duration=2",
    "-c:a",
    "libmp3lame",
    "-b:a",
    "32k",
    f("b.mp3"),
  ]);
  const video = ["-f", "lavfi", "-i", "color=c=blue:s=64x64:r=10", "-t", "3"];
  ffmpeg([...video, ...silence, "-c:v", "mpeg4", "-c:a", "aac", "-shortest", f("aac.mp4")]);
  ffmpeg([...video, ...silence, "-c:v", "mpeg4", "-c:a", "ac3", "-shortest", f("ac3.mp4")]);
  ffmpeg(["-f", "lavfi", "-i", "color=c=red:s=400x400", "-frames:v", "1", f("c.jpg")]);
  ffmpeg(["-f", "lavfi", "-i", "color=c=green:s=400x400", "-frames:v", "1", f("c.png")]);
  ffmpeg([
    "-f",
    "lavfi",
    "-i",
    "color=c=purple:s=400x400",
    "-frames:v",
    "1",
    "-c:v",
    "libwebp",
    f("c.webp"),
  ]);
  return {
    mp3: read("a.mp3"),
    mp3b: read("b.mp3"),
    mp4Aac: read("aac.mp4"),
    mp4Ac3: read("ac3.mp4"),
    jpg: read("c.jpg"),
    png: read("c.png"),
    webp: read("c.webp"),
  };
}

// --- a fake publisher: feeds, enclosures, redirects --------------------------------------------

export interface FeedItem {
  guid?: string | null;
  title?: string;
  /** Epoch ms. */
  pubDate?: number;
  url?: string;
  type?: string;
  length?: number;
  duration?: string;
}

export function feedXml(o: {
  title?: string;
  items: FeedItem[];
  author?: string;
  cover?: string;
  ttl?: number;
  extra?: string;
}): string {
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;");
  const items = o.items
    .map((i) => {
      const guid = i.guid === undefined ? `g-${i.url}` : i.guid;
      return `<item><title>${esc(i.title ?? "Episode")}</title>${guid === null ? "" : `<guid>${esc(guid)}</guid>`}${
        i.pubDate !== undefined ? `<pubDate>${new Date(i.pubDate).toUTCString()}</pubDate>` : ""
      }${i.duration ? `<itunes:duration>${i.duration}</itunes:duration>` : ""}<enclosure url="${esc(i.url ?? "")}" type="${i.type ?? "audio/mpeg"}" length="${i.length ?? 1000}"/></item>`;
    })
    .join("");
  return `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd"><channel><title>${esc(o.title ?? "Test Show")}</title><link>https://example.com/show</link>${
    o.author ? `<itunes:author>${esc(o.author)}</itunes:author>` : ""
  }${o.cover ? `<itunes:image href="${esc(o.cover)}"/>` : ""}${o.ttl ? `<ttl>${o.ttl}</ttl>` : ""}${o.extra ?? ""}${items}</channel></rss>`;
}

type Handler = (req: IncomingMessage, res: ServerResponse, n: number) => void | Promise<void>;

export class Publisher {
  readonly server: Server;
  readonly sockets = new Set<Socket>();
  /** TCP connections accepted (a refused request must leave this at 0). */
  connections = 0;
  readonly requests: { method: string; url: string; headers: IncomingMessage["headers"] }[] = [];
  private readonly routes = new Map<string, Handler>();
  private readonly hits = new Map<string, number>();
  port = 0;

  constructor() {
    this.server = createServer((req, res) => {
      const path = (req.url ?? "/").split("?", 1)[0] as string;
      this.requests.push({
        method: req.method ?? "GET",
        url: req.url ?? "/",
        headers: req.headers,
      });
      const n = (this.hits.get(path) ?? 0) + 1;
      this.hits.set(path, n);
      const h = this.routes.get(path);
      if (!h) {
        res.writeHead(404, { "content-type": "text/plain" }).end("no such route");
        return;
      }
      Promise.resolve(h(req, res, n)).catch(() => res.destroy());
    });
    this.server.on("connection", (s) => {
      this.connections++;
      this.sockets.add(s);
      s.on("close", () => this.sockets.delete(s));
    });
  }

  async start(): Promise<this> {
    await new Promise<void>((r) => this.server.listen(0, "127.0.0.1", r));
    this.port = (this.server.address() as AddressInfo).port;
    return this;
  }

  get base(): string {
    return `http://127.0.0.1:${this.port}`;
  }
  url = (path: string) => `${this.base}${path}`;
  hitsOf = (path: string) => this.hits.get(path) ?? 0;

  on(path: string, h: Handler): this {
    this.routes.set(path, h);
    return this;
  }

  /** A feed with ETag / Last-Modified validators (`If-None-Match` gets a 304). Replaceable via `body`. */
  feed(path: string, body: () => string): this {
    return this.on(path, (req, res) => {
      const xml = body();
      const etag = `"${createHash("sha1").update(xml).digest("hex").slice(0, 12)}"`;
      if (req.headers["if-none-match"] === etag) {
        res.writeHead(304, { etag }).end();
        return;
      }
      res.writeHead(200, {
        "content-type": "application/rss+xml",
        etag,
        "last-modified": "Mon, 02 Nov 2026 10:00:00 GMT",
      });
      res.end(xml);
    });
  }

  /** A static file with `Range` support (unless `ranges` is false). */
  file(
    path: string,
    body: Buffer,
    o: { type?: string; ranges?: boolean; etag?: string } = {},
  ): this {
    return this.on(path, (req, res) => {
      const type = o.type ?? "audio/mpeg";
      const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? "");
      const base = { "content-type": type, ...(o.etag ? { etag: o.etag } : {}) };
      if (o.ranges !== false) {
        if (range) {
          const a =
            range[1] === "" ? Math.max(body.length - Number(range[2]), 0) : Number(range[1]);
          const b =
            range[1] === "" || range[2] === ""
              ? body.length - 1
              : Math.min(Number(range[2]), body.length - 1);
          if (a >= body.length) {
            res.writeHead(416, { "content-range": `bytes */${body.length}` }).end();
            return;
          }
          res.writeHead(206, {
            ...base,
            "accept-ranges": "bytes",
            "content-range": `bytes ${a}-${b}/${body.length}`,
            "content-length": String(b - a + 1),
          });
          res.end(req.method === "HEAD" ? undefined : body.subarray(a, b + 1));
          return;
        }
        res.writeHead(200, {
          ...base,
          "accept-ranges": "bytes",
          "content-length": String(body.length),
        });
      } else {
        res.writeHead(200, { ...base, "content-length": String(body.length) });
      }
      res.end(req.method === "HEAD" ? undefined : body);
    });
  }

  redirect(path: string, to: string, status = 302): this {
    return this.on(path, (_req, res) => {
      res.writeHead(status, { location: to }).end();
    });
  }

  async close(): Promise<void> {
    for (const s of this.sockets) s.destroy();
    await new Promise<void>((r) => this.server.close(() => r()));
  }
}

// --- a store that records every bucket operation ------------------------------------------------

export class FakePodcastStore {
  objects = new Map<string, { body: Buffer; etag: string; contentType?: string }>();
  /** Command-style names of every operation that would be a bucket request. */
  calls: string[] = [];
  presigns: string[] = [];
  gets: { key: string; range?: string; ifMatch?: string }[] = [];
  /** Key -> make `upload` fail this many times first. */
  failUploads = 0;

  constructor(public readOnly = false) {}

  private n = 0;
  async head(key: string) {
    this.calls.push("HeadObjectCommand");
    const o = this.objects.get(key);
    return o
      ? {
          size: o.body.length,
          etag: `"${o.etag}"`,
          lastModified: new Date(),
          contentType: o.contentType,
          metadata: {},
        }
      : null;
  }
  async upload(key: string, file: string, opts: { contentType?: string } = {}) {
    if (this.readOnly) {
      this.calls.push("refused:Upload");
      throw new ReadOnlyViolationError("Upload");
    }
    this.calls.push("PutObjectCommand");
    if (this.failUploads > 0) {
      this.failUploads--;
      throw new Error("simulated upload failure");
    }
    const body = readFileSync(file);
    this.objects.set(key, { body, etag: `etag${++this.n}`, contentType: opts.contentType });
  }
  async delete(key: string) {
    if (this.readOnly) {
      this.calls.push("refused:DeleteObject");
      throw new ReadOnlyViolationError("DeleteObject");
    }
    this.calls.push("DeleteObjectCommand");
    this.objects.delete(key);
  }
  async presignGet(key: string, ttl: number) {
    this.presigns.push(key);
    return `https://bucket.test/${encodeURIComponent(key)}?X-Amz-Signature=deadbeefdeadbeefdeadbeef&X-Amz-Expires=${ttl}`;
  }
  async getObject(
    key: string,
    opts: { range?: string; ifMatch?: string; signal?: AbortSignal } = {},
  ) {
    this.calls.push("GetObjectCommand");
    this.gets.push({ key, range: opts.range, ifMatch: opts.ifMatch });
    const o = this.objects.get(key);
    if (!o) throw Object.assign(new Error("NoSuchKey"), { name: "NoSuchKey" });
    if (opts.ifMatch && opts.ifMatch !== o.etag) {
      throw Object.assign(new Error("PreconditionFailed"), {
        name: "PreconditionFailed",
        $metadata: { httpStatusCode: 412 },
      });
    }
    let body = o.body;
    let contentRange: string | undefined;
    const m = /^bytes=(\d+)-(\d+)$/.exec(opts.range ?? "");
    if (m) {
      body = o.body.subarray(Number(m[1]), Number(m[2]) + 1);
      contentRange = `bytes ${m[1]}-${m[2]}/${o.body.length}`;
    }
    return { body: Readable.from([body]), contentLength: body.length, contentRange, etag: o.etag };
  }
}

// --- the whole podcast test world ---------------------------------------------------------------

export interface PodcastEnvOptions {
  /** `SB_PODCAST_ALLOW_HOSTS`; default allows the loopback fake servers. `""` allows nothing. */
  allow?: string;
  readOnly?: boolean;
  /** Extra SB_* settings. */
  settings?: Record<string, string>;
  store?: unknown;
  resolver?: Resolver;
  transport?: Transport;
  preserve?: PodcastsDeps["preserve"];
  cache?: PodcastsDeps["cache"];
  downloadLimits?: PodcastsDeps["downloadLimits"];
  service?: PodcastsDeps["service"];
  random?: () => number;
  discoverLimiter?: PodcastsDeps["discoverLimiter"];
  /** YouTube: the fake yt-dlp runner and backends (no test may start yt-dlp or touch YouTube). */
  ytdlpRunner?: PodcastsDeps["ytdlpRunner"];
  youtubeSleep?: PodcastsDeps["youtubeSleep"];
  youtubeListWaitMs?: PodcastsDeps["youtubeListWaitMs"];
  youtubeBackends?: PodcastsDeps["youtubeBackends"];
  youtubeLocalGate?: PodcastsDeps["youtubeLocalGate"];
  youtubeWorkerUpload?: PodcastsDeps["youtubeWorkerUpload"];
  downloads?: { maxPerUser: number; maxBgPerUser: number };
  /** Phase 9b: mount the OAuth and MCP endpoints. */
  mcp?: { admin?: boolean };
  /** Snippet sharing: mounts the share routes (see `MediaEnvOptions.shares`). */
  shares?: Parameters<typeof makeMediaEnv>[0] extends infer M
    ? M extends { shares?: infer S }
      ? S
      : never
    : never;
}

// --- an in-memory network: names resolve to chosen addresses, requests are answered by hand -----

export interface FakeReply {
  status?: number;
  headers?: Record<string, string>;
  body?: Buffer | string;
}

export function makeFakeNet() {
  /** Host name -> addresses it resolves to right now (flip them to simulate DNS rebinding). */
  const dns = new Map<string, string[]>();
  const handlers = new Map<string, (path: string, req: TransportRequest) => FakeReply>();
  const connected: { address: string; host: string; path: string }[] = [];
  let lookups = 0;
  const resolver: Resolver = async (host) => {
    lookups++;
    const addrs = dns.get(host);
    if (!addrs) throw Object.assign(new Error("nx"), { code: "ENOTFOUND" });
    return addrs.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));
  };
  const transport: Transport = async (req) => {
    const host = req.hostHeader.replace(/:\d+$/, "");
    connected.push({ address: req.address, host, path: req.path });
    const r = handlers.get(host)?.(req.path, req) ?? { status: 404 };
    const body = Buffer.from(r.body ?? "");
    return {
      status: r.status ?? 200,
      headers: { "content-length": String(body.length), ...r.headers },
      body: Readable.from([body]),
    };
  };
  return {
    dns,
    handlers,
    connected,
    resolver,
    transport,
    get lookups() {
      return lookups;
    },
    site(
      host: string,
      address: string,
      handler: (path: string, req: TransportRequest) => FakeReply,
    ) {
      dns.set(host, [address]);
      handlers.set(host, handler);
    },
  };
}

export function makePodcastEnv(o: PodcastEnvOptions = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), "sb-pod-"));
  mkdirSync(join(dataDir, "tmp"), { recursive: true });
  const config = loadConfig({
    SB_PUBLIC_URL: "https://sb.example.test",
    SB_SECRET_KEY: "x".repeat(40),
    SB_S3_ENDPOINT: "http://127.0.0.1:9000",
    SB_S3_BUCKET: "b",
    SB_S3_ACCESS_KEY_ID: "k",
    SB_S3_SECRET_ACCESS_KEY: "s",
    SB_DATA_DIR: dataDir,
    SB_S3_READ_ONLY: o.readOnly ? "true" : "false",
    SB_PODCAST_ALLOW_HOSTS: o.allow ?? "127.0.0.1:*",
    SB_PODCAST_PRESERVE_CONCURRENCY: "1",
    SB_LOG_LEVEL: "silent",
    ...o.settings,
  });
  const store = (o.store ?? new FakePodcastStore(o.readOnly)) as FakePodcastStore;
  const env = makeMediaEnv({
    mcp: o.mcp,
    shares: o.shares,
    store,
    artDir: config.artDir,
    downloads: o.downloads,
    makePodcasts: (e, { metrics }) =>
      createPodcasts({
        db: e.opened.db,
        config,
        store: store as never,
        logger: createSilentLogger(),
        metrics,
        version: "test",
        now: () => e.clock.t,
        random: o.random ?? (() => 0.5),
        resolver: o.resolver,
        transport: o.transport,
        preserve: { headroomBytes: 0, ...o.preserve },
        cache: { headroomBytes: 0, ...o.cache },
        downloadLimits: o.downloadLimits,
        service: o.service,
        discoverLimiter: o.discoverLimiter,
        ytdlpRunner: o.ytdlpRunner,
        youtubeSleep: o.youtubeSleep,
        youtubeListWaitMs: o.youtubeListWaitMs,
        youtubeBackends: o.youtubeBackends,
        youtubeLocalGate: o.youtubeLocalGate,
        youtubeWorkerUpload: o.youtubeWorkerUpload,
      }),
  });
  const pods = env.podcasts;
  if (!pods) throw new Error("podcasts not built");

  /** A podcast library with: admin, library admin, listener (no download), downloader, outsider. */
  async function world() {
    const admin = await env.addUser("admin", { admin: true });
    const lib = env.svc.libraries.create({ name: "Pods", kind: "podcast", prefix: "podcasts/" });
    const lib2 = env.svc.libraries.create({
      name: "More Pods",
      kind: "podcast",
      prefix: "more-pods/",
    });
    const books = env.svc.libraries.create({ name: "Books", kind: "book", prefix: "books/" });
    const libAdmin = await env.addUser("libadmin");
    const otherAdmin = await env.addUser("otheradmin");
    const listener = await env.addUser("listener");
    const noDl = await env.addUser("nodl");
    const outsider = await env.addUser("outsider");
    const grant = (
      u: { id: string },
      libraryId: string,
      role: "listener" | "library_admin",
      canDownload = true,
    ) => env.svc.libraries.setGrant({ libraryId, userId: u.id, role, canDownload });
    grant(libAdmin, lib.id, "library_admin");
    grant(otherAdmin, lib2.id, "library_admin");
    // Saving episodes counts against the adder's allowance; library admins get a roomy one here
    // (tests of the limits set their own).
    for (const u of [libAdmin, otherAdmin]) {
      env.opened.db
        .update(users)
        .set({ maxStorageBytes: 50 * 1024 ** 3 })
        .where(eq(users.id, u.id))
        .run();
    }
    grant(listener, lib.id, "listener");
    grant(noDl, lib.id, "listener", false);
    const cookies = {
      admin: await env.cookieFor(admin),
      libAdmin: await env.cookieFor(libAdmin),
      otherAdmin: await env.cookieFor(otherAdmin),
      listener: await env.cookieFor(listener),
      noDl: await env.cookieFor(noDl),
      outsider: await env.cookieFor(outsider),
    };
    return { admin, lib, lib2, books, libAdmin, otherAdmin, listener, noDl, outsider, cookies };
  }

  return { ...env, pods, store, config, dataDir, world };
}

export type PodcastEnv = ReturnType<typeof makePodcastEnv>;
