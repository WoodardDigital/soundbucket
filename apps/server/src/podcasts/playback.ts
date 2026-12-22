/**
 * Episode playback (phase 4 spec 4a.11): source choice for `/stream`, the enclosure proxy, and
 * serving the local audio-cache files. Every upstream hop goes through `safeFetch`; the upstream's
 * text is never returned (`502 upstream_error` carries nothing from it).
 */
import { createReadStream } from "node:fs";
import type { Readable, Transform } from "node:stream";
import type { EpisodeStreamResponse } from "@soundbucket/api";
import type { FastifyReply, FastifyRequest } from "fastify";
import { HttpError, notFound } from "../http/errors.js";
import { encodeFilename, ifRangeMatches, parseRange } from "../playback/range.js";
import type { PodcastEnv } from "./env.js";
import { FetchError, type SafeFetch } from "./safe-fetch.js";
import { checkUrl } from "./ssrf.js";
import { drivePodcastStoreFor } from "./store.js";

const VIDEO_TYPES = new Set(["video/mp4", "video/x-m4v", "video/m4v"]);
const EXT_MIME: Record<string, string> = {
  mp3: "audio/mpeg",
  m4a: "audio/mp4",
  aac: "audio/aac",
  ogg: "audio/ogg",
  oga: "audio/ogg",
  opus: "audio/ogg",
  flac: "audio/flac",
  wav: "audio/wav",
  mp4: "video/mp4",
  m4v: "video/mp4",
};

const SAFE_TYPE = /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/;

/** The feed's declared type when it is audio or video, else a guess from the URL path. */
export function guessMime(type: string | null, url: string): string {
  const t = (type ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  // Only a well-formed token reaches a header (no CR/LF or other control characters).
  if (SAFE_TYPE.test(t) && (t.startsWith("audio/") || VIDEO_TYPES.has(t))) return t;
  try {
    const ext = /\.([a-z0-9]+)$/.exec(new URL(url).pathname.toLowerCase())?.[1] ?? "";
    return EXT_MIME[ext] ?? "application/octet-stream";
  } catch {
    return "application/octet-stream";
  }
}

/** Upstream `Content-Type` if it is audio or MP4 video, else the feed's guess. */
export function proxyContentType(upstream: string | undefined, guess: string): string {
  const t = (upstream ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  if (SAFE_TYPE.test(t) && (t.startsWith("audio/") || VIDEO_TYPES.has(t))) return t;
  return guess;
}

export interface StreamRow {
  id: string;
  enclosureUrl: string;
  enclosureType: string | null;
  mediaKind: "audio" | "video";
  durationMs: number | null;
  keepVideo: boolean;
  copy: { key: string; mime: string; fileId?: string } | null;
  /** The episode's library: a copy in a Drive podcast library is streamed by the server. */
  libraryId?: string;
}

/**
 * Source order: healthy preserved copy, https enclosure played directly, else the proxy.
 *
 * A copy in a Google Drive podcast library has no presigned URL: it plays through the server's own
 * episode route (`/fetch`, the Drive reader with block cache, stream limits and `Range`), reported as
 * `proxy`. While the owner's Drive connection is unusable the copy is skipped and the publisher's
 * enclosure is used, exactly as for an unhealthy copy.
 */
export async function chooseStream(
  env: PodcastEnv,
  row: StreamRow,
  ttlSeconds: number,
): Promise<EpisodeStreamResponse> {
  const proxyUrl = `/api/episodes/${row.id}/fetch`;
  const now = env.now();
  // Listeners' browsers fetch a direct URL, so it must pass the outbound policy (public name or
  // address, port 443/80, no userinfo) as if the server fetched it; otherwise the proxy is used and
  // refuses it. The operator allow-list is deliberately not applied: it names the server's network.
  const httpsEnclosure = row.enclosureUrl.startsWith("https:") && checkUrl(row.enclosureUrl).ok;
  const enclosureSource = !env.cfg.proxyAll && httpsEnclosure ? "direct" : "proxy";
  const enclosureUrl = enclosureSource === "direct" ? row.enclosureUrl : proxyUrl;
  const enclosureMime = guessMime(row.enclosureType, row.enclosureUrl);

  let source: EpisodeStreamResponse["source"];
  let url: string;
  let mime: string;
  let expiresAt = now + ttlSeconds * 1000;
  let presigned: string | null = null;
  const drive = row.copy && row.libraryId ? drivePodcastStoreFor(env, row.libraryId) : null;
  if (row.copy && drive) {
    if (drive.canStream()) {
      source = "proxy";
      url = proxyUrl;
      mime = row.copy.mime;
    } else {
      source = enclosureSource;
      url = enclosureUrl;
      mime = enclosureMime;
    }
  } else if (row.copy) {
    presigned = await env.store.presignGet(row.copy.key, ttlSeconds);
    source = "presigned";
    url = presigned;
    mime = row.copy.mime;
    expiresAt = now + ttlSeconds * 1000;
  } else {
    source = enclosureSource;
    url = enclosureUrl;
    mime = enclosureMime;
  }
  let watch: EpisodeStreamResponse["watch"] = null;
  if (row.mediaKind === "video") {
    // A preserved copy that kept its video, else the enclosure (direct or proxy as above).
    watch =
      presigned && row.copy?.mime.startsWith("video/")
        ? { source: "presigned", url: presigned }
        : drive && source === "proxy" && row.copy?.mime.startsWith("video/")
          ? { source: "proxy", url: proxyUrl }
          : { source: enclosureSource, url: enclosureUrl };
  }
  env.metrics.episodeStreams.inc({ source });
  return {
    expiresAt,
    source,
    url,
    mime,
    durationMs: row.durationMs,
    mediaKind: row.mediaKind,
    fallbackUrl: proxyUrl,
    // Segments apply only to this exact file; the publisher's enclosure has none.
    fileId:
      source === "presigned" || (row.copy && source === "proxy" && drive)
        ? (row.copy?.fileId ?? null)
        : null,
    watch,
  };
}

const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

/** A single `bytes=a-b` range is forwarded upstream; anything else is dropped. */
export function forwardableRange(header: string | undefined): string | undefined {
  if (!header) return undefined;
  const h = header.trim();
  return /^bytes=(\d+-\d*|-\d+)$/.test(h) ? h : undefined;
}

export interface ProxyContext {
  fetch: SafeFetch;
  logger: PodcastEnv["logger"];
}

/**
 * Stream an enclosure through `safeFetch` with the client's single `Range` and `If-Range`
 * forwarded. A `206` and its `Content-Range` pass through; an upstream `200` to a ranged request is
 * returned as `200` with the full body (no emulation). A truncated upstream body destroys the client
 * connection so a cut file can never look complete.
 */
export async function serveEnclosureProxy(
  ctx: ProxyContext,
  req: FastifyRequest,
  reply: FastifyReply,
  row: { id: string; title: string; enclosureUrl: string; enclosureType: string | null },
  opts: {
    purpose: "play" | "download";
    release: () => void;
    /** A pass-through byte counter for the body (per-user bandwidth); absent: not counted. */
    meter?: () => Transform;
  },
): Promise<FastifyReply> {
  const ac = new AbortController();
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    opts.release();
  };
  reply.raw.once("close", () => {
    release();
    if (!reply.raw.writableFinished) ac.abort();
  });
  try {
    const res = await ctx.fetch({
      url: row.enclosureUrl,
      purpose: opts.purpose,
      method: req.method === "HEAD" ? "HEAD" : "GET",
      headers: {
        range: forwardableRange(first(req.headers.range)),
        "if-range": first(req.headers["if-range"])?.slice(0, 200),
        accept: "audio/*, video/mp4, */*;q=0.5",
      },
      decode: false,
      signal: ac.signal,
    });
    if (res.status === 404 || res.status === 410) {
      res.destroy();
      throw notFound("episode media");
    }
    if (res.status === 416) {
      res.destroy();
      return reply
        .code(416)
        .header("cache-control", "no-store")
        .send({ error: { code: "range_not_satisfiable", message: "range not satisfiable" } });
    }
    if (res.status !== 200 && res.status !== 206) {
      res.destroy();
      throw new HttpError(502, "upstream_error", "the publisher could not serve this episode");
    }
    const guess = guessMime(row.enclosureType, row.enclosureUrl);
    const type = proxyContentType(first(res.headers["content-type"]), guess);
    const ext = Object.entries(EXT_MIME).find(([, m]) => m === type)?.[0] ?? "bin";
    const disp = opts.purpose === "download" ? "attachment" : "inline";
    reply
      .code(res.status)
      .header("content-type", type)
      .header("x-content-type-options", "nosniff")
      .header("cache-control", "no-store")
      .header(
        "content-disposition",
        `${disp}; filename*=UTF-8''${encodeFilename(`${row.title.slice(0, 80)}.${ext}`)}`,
      );
    for (const h of ["content-length", "accept-ranges", "etag", "content-range"] as const) {
      const v = first(res.headers[h]);
      if (v) reply.header(h, v);
    }
    if (req.method === "HEAD") {
      res.destroy();
      release();
      return reply.send();
    }
    res.body.on("error", () => {
      // Headers are out: ending cleanly would pass a cut file off as complete.
      reply.raw.destroy();
    });
    return reply.send(opts.meter ? pipeMetered(res.body, opts.meter()) : res.body);
  } catch (err) {
    release();
    if (err instanceof HttpError) throw err;
    if (err instanceof FetchError) {
      // Blocked redirect, timeout, DNS, TLS, too large: nothing of the upstream is echoed.
      ctx.logger.warn({ code: err.code, host: err.host }, "podcast proxy upstream failure");
      throw new HttpError(502, "upstream_error", "the publisher could not serve this episode");
    }
    throw err;
  }
}

export interface LocalFile {
  path: string;
  size: number;
  etag: string;
  mime: string;
  name: string;
}

/** Serve a local file (the audio cache) with `Range`, `If-Range`, strong ETag and `416`. */
export function serveLocalFile(
  req: FastifyRequest,
  reply: FastifyReply,
  f: LocalFile,
  opts: {
    attachment: boolean;
    release: () => void;
    meter?: () => Transform;
    /** Default `no-store`. */
    cacheControl?: string;
  },
): FastifyReply {
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    opts.release();
  };
  const range = parseRange(
    ifRangeMatches(first(req.headers["if-range"]), f.etag) ? first(req.headers.range) : undefined,
    f.size,
  );
  reply
    .header("accept-ranges", "bytes")
    .header("content-type", f.mime)
    .header("etag", `"${f.etag}"`)
    .header("x-content-type-options", "nosniff")
    .header("cache-control", opts.cacheControl ?? "no-store")
    .header(
      "content-disposition",
      `${opts.attachment ? "attachment" : "inline"}; filename*=UTF-8''${encodeFilename(f.name)}`,
    );
  if (range.kind === "unsatisfiable") {
    release();
    return reply
      .code(416)
      .header("content-type", "application/json; charset=utf-8")
      .header("content-range", `bytes */${f.size}`)
      .send({ error: { code: "range_not_satisfiable", message: "range not satisfiable" } });
  }
  const start = range.kind === "partial" ? range.start : 0;
  const end = range.kind === "partial" ? range.end : f.size - 1;
  const length = f.size === 0 ? 0 : end - start + 1;
  reply.header("content-length", String(length));
  if (range.kind === "partial") {
    reply.code(206).header("content-range", `bytes ${start}-${end}/${f.size}`);
  }
  if (req.method === "HEAD") {
    release();
    return reply.send();
  }
  const stream = createReadStream(f.path, f.size === 0 ? undefined : { start, end });
  reply.raw.once("close", () => {
    release();
    stream.destroy();
  });
  return reply.send(opts.meter ? pipeMetered(stream, opts.meter()) : stream);
}

/** Pipe `body` through a meter: errors and a closed response tear down both ends. */
function pipeMetered(body: Readable, meter: Transform): Transform {
  body.on("error", (err) => meter.destroy(err));
  body.pipe(meter);
  meter.once("close", () => body.destroy());
  return meter;
}
