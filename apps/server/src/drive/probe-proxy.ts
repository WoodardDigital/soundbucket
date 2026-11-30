/**
 * The internal loopback probe proxy (PHASE6-SPEC 6a.9). ffprobe and ffmpeg never receive a Google URL or
 * a Google token: for a Drive object they get `http://127.0.0.1:<port>/p/<token>/<name>.<ext>`, served by
 * a second HTTP listener bound to 127.0.0.1 only. The token is 256 random bits held in memory with a
 * budget and an expiry; the path carries no host or id, so the proxy cannot be used as a generic fetcher.
 * It serves bytes through exactly the same read path as playback (Range, cache, limits, backoff).
 */
import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { HttpError } from "../http/errors.js";
import { parseRange } from "../playback/range.js";
import { extOf } from "./tree.js";

export const PROBE_TTL_MS = 15 * 60_000;
export const PROBE_BUDGET = 500;

/** What the proxy needs from a Drive store: size and bytes by key. */
export interface ProbeSource {
  stat(key: string): { size: number; etag: string | null; fileId?: string } | null;
  read(
    key: string,
    o: { start: number; end: number; signal?: AbortSignal },
  ): Promise<{ body: NodeJS.ReadableStream & { destroy(): unknown }; length: number }>;
}

interface Grant {
  libraryId: string;
  key: string;
  /** The file (and version) the token was issued for: a node replaced at the key is not served. */
  bind: { fileId: string; md5: string | null } | null;
  expiresAt: number;
  budget: number;
}

export interface ProbeProxyDeps {
  sourceFor: (libraryId: string) => ProbeSource | null;
  now: () => number;
}

const MIME: Record<string, string> = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
};

export class ProbeProxy {
  private server: Server | null = null;
  private port = 0;
  private readonly grants = new Map<string, Grant>();

  constructor(private readonly d: ProbeProxyDeps) {}

  /** Bind to 127.0.0.1 on an ephemeral port. Never published, never behind the reverse proxy. */
  async start(): Promise<void> {
    if (this.server) return;
    this.server = createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((resolve, reject) => {
      this.server?.once("error", reject);
      this.server?.listen(0, "127.0.0.1", resolve);
    });
    this.port = (this.server.address() as AddressInfo).port;
  }

  async stop(): Promise<void> {
    const s = this.server;
    this.server = null;
    this.grants.clear();
    if (!s) return;
    s.closeAllConnections();
    await new Promise<void>((r) => s.close(() => r()));
  }

  get listening(): boolean {
    return this.server !== null;
  }

  get boundPort(): number {
    return this.port;
  }

  /** A short-lived URL for one file. `release()` revokes it. */
  register(
    libraryId: string,
    key: string,
    bind: { fileId: string; md5: string | null } | null = null,
  ): { url: string; ext: string; release(): void } {
    if (!this.server) throw new Error("probe proxy is not running");
    const token = randomBytes(32).toString("hex");
    this.grants.set(token, {
      libraryId,
      key,
      bind,
      expiresAt: this.d.now() + PROBE_TTL_MS,
      budget: PROBE_BUDGET,
    });
    const name = key.slice(key.lastIndexOf("/") + 1);
    const ext = extOf(name);
    // The name in the URL only carries the extension that pins the demuxer; it is not an identifier.
    const url = `http://127.0.0.1:${this.port}/p/${token}/file${ext}`;
    return { url, ext, release: () => void this.grants.delete(token) };
  }

  /** Revoke every token of a library (library change, disconnect). */
  revokeLibrary(libraryId: string): void {
    for (const [t, g] of this.grants) if (g.libraryId === libraryId) this.grants.delete(t);
  }

  get activeTokens(): number {
    return this.grants.size;
  }

  private reject(res: ServerResponse, status: number): void {
    res.writeHead(status, { "content-type": "text/plain", "cache-control": "no-store" });
    res.end();
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = req.method ?? "";
    if (method !== "GET" && method !== "HEAD") return this.reject(res, 405);
    const h = req.headers;
    if (h.forwarded || Object.keys(h).some((k) => k.startsWith("x-forwarded-"))) {
      return this.reject(res, 400);
    }
    if (h.host !== `127.0.0.1:${this.port}`) return this.reject(res, 400);
    const m = /^\/p\/([0-9a-f]{64})\/[^/]+$/.exec((req.url ?? "").split("?", 1)[0] ?? "");
    if (!m) return this.reject(res, 404);
    const token = m[1] as string;
    const g = this.grants.get(token);
    if (!g || g.expiresAt <= this.d.now() || g.budget <= 0) {
      this.grants.delete(token);
      return this.reject(res, 404);
    }
    g.budget--;
    const src = this.d.sourceFor(g.libraryId);
    const info = src?.stat(g.key);
    if (!src || !info) return this.reject(res, 404);
    if (g.bind && (info.fileId !== g.bind.fileId || info.etag !== g.bind.md5)) {
      return this.reject(res, 404);
    }
    const rng = parseRange(typeof h.range === "string" ? h.range : undefined, info.size);
    if (rng.kind === "unsatisfiable") {
      res.writeHead(416, { "content-range": `bytes */${info.size}` });
      res.end();
      return;
    }
    const start = rng.kind === "partial" ? rng.start : 0;
    const end = rng.kind === "partial" ? rng.end : info.size - 1;
    const length = info.size === 0 ? 0 : end - start + 1;
    const headers: Record<string, string | number> = {
      "accept-ranges": "bytes",
      "content-type": MIME[extOf(g.key)] ?? "application/octet-stream",
      "content-length": length,
      "cache-control": "no-store",
    };
    if (rng.kind === "partial") headers["content-range"] = `bytes ${start}-${end}/${info.size}`;
    if (method === "HEAD" || length === 0) {
      res.writeHead(rng.kind === "partial" ? 206 : 200, headers);
      res.end();
      return;
    }
    const ac = new AbortController();
    res.once("close", () => {
      if (!res.writableFinished) ac.abort();
    });
    try {
      const out = await src.read(g.key, { start, end, signal: ac.signal });
      res.writeHead(rng.kind === "partial" ? 206 : 200, headers);
      out.body.pipe(res);
      res.once("close", () => out.body.destroy());
      out.body.on("error", () => res.destroy());
    } catch (e) {
      // A busy library (limiter timeout) is "try later", not an upstream failure.
      if (!res.headersSent)
        this.reject(res, e instanceof HttpError && e.status === 429 ? 503 : 502);
      else res.destroy();
    }
  }
}
