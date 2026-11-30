import { Transform } from "node:stream";
import type { FastifyReply, FastifyRequest } from "fastify";
import { requireUser } from "../auth/authorize.js";
import type { UsageSource } from "../db/schema.js";
import type { DownloadLimiter } from "../playback/limiter.js";
import { encodeFilename, ifRangeMatches, parseRange } from "../playback/range.js";
import { isPreconditionFailed } from "../storage/s3.js";
import { isProxied } from "../storage/storage.js";
import type { HttpContext } from "./context.js";
import { forbidden, HttpError } from "./errors.js";
import { forViewer, type MediaHttpDeps, storeForLibraryId } from "./media.js";
import type { HttpApp } from "./session.js";

export interface DownloadFile {
  libraryId: string;
  key: string;
  size: number;
  etag: string | null;
  mime: string;
}

const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

/**
 * The download proxy for one file (books and tracks share it): `listener` role and `can_download`,
 * single `Range` and `If-Range`, `If-Match` with the scan ETag (`412` becomes `409 stale_item`),
 * strict streaming with back-pressure and abort on disconnect, per-user caps.
 */
export async function serveDownload(
  app: HttpApp,
  h: HttpContext,
  m: MediaHttpDeps,
  req: FastifyRequest,
  reply: FastifyReply,
  file: DownloadFile,
  logFields: Record<string, unknown>,
  /**
   * Phase 4: playback of a preserved podcast copy through the proxy needs no `can_download`, is
   * `inline` and has its own per-user cap. Books and tracks pass nothing and behave as before.
   */
  opts: {
    requireDownload?: boolean;
    inline?: boolean;
    limiter?: DownloadLimiter;
    /** Which bandwidth meter the bytes go to (default `download`). */
    source?: UsageSource;
  } = {},
) {
  const { user } = requireUser(req);
  app.authorizer.requireLibraryRole(req, file.libraryId, "listener");
  const grant = h.svc.libraries
    .listAccessible(user.id)
    .find((a) => a.library.id === file.libraryId);
  if (opts.requireDownload !== false && !grant?.canDownload)
    throw forbidden("downloads are not allowed on this library", "download_forbidden");

  const range = parseRange(
    ifRangeMatches(first(req.headers["if-range"]), file.etag) ? req.headers.range : undefined,
    file.size,
  );
  const name = file.key.slice(file.key.lastIndexOf("/") + 1);
  const setHeaders = () => {
    reply
      .header("accept-ranges", "bytes")
      .header("content-type", file.mime)
      .header(
        "content-disposition",
        `${opts.inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeFilename(name)}`,
      )
      .header("cache-control", "no-store");
    if (file.etag) reply.header("etag", `"${file.etag}"`);
  };
  if (range.kind === "unsatisfiable") {
    return reply
      .code(416)
      .header("accept-ranges", "bytes")
      .header("content-range", `bytes */${file.size}`)
      .send({ error: { code: "range_not_satisfiable", message: "range not satisfiable" } });
  }
  const start = range.kind === "partial" ? range.start : 0;
  const end = range.kind === "partial" ? range.end : file.size - 1;
  const length = file.size === 0 ? 0 : end - start + 1;
  const finalHeaders = () => {
    setHeaders();
    reply.header("content-length", String(length));
    if (range.kind === "partial") {
      reply.code(206).header("content-range", `bytes ${start}-${end}/${file.size}`);
    }
  };
  if (req.method === "HEAD") {
    finalHeaders();
    return reply.send();
  }

  const background = (req.query as { bg?: string } | undefined)?.bg === "1";
  const store = storeForLibraryId(h, m, file.libraryId);
  // Proxied (Drive) playback counts every client stream, cache hits included, against its own cap.
  const proxied = isProxied(store);
  const limiter = opts.limiter ?? (proxied ? (m.driveLimiter ?? m.limiter) : m.limiter);
  const release = limiter.acquire(user.id, background);
  if (!release) {
    if (proxied) {
      throw new HttpError(429, "too_many_streams", "too many streams are open", {
        "retry-after": "3",
      });
    }
    throw new HttpError(429, "too_many_downloads", "too many downloads in progress", {
      "retry-after": "5",
    });
  }
  const ac = new AbortController();
  let done = false;
  m.metrics.downloadsActive.inc();
  const finish = () => {
    if (done) return;
    done = true;
    release();
    m.metrics.downloadsActive.dec();
    if (!reply.raw.writableFinished) ac.abort();
  };
  reply.raw.once("close", finish);
  try {
    const obj = await store.getObject(file.key, {
      range: range.kind === "partial" ? `bytes=${start}-${end}` : undefined,
      // 412 means the object changed since the scan: never serve a mixed or stale body.
      ifMatch: file.etag ?? undefined,
      signal: ac.signal,
    });
    const onChunk = (n: number) => m.metrics.downloadBytes.inc(n);
    // Per-user bandwidth is recorded by the meter once the response closes (aborts count what
    // was sent); without a usage service this is the plain pass-through counter it always was.
    const counter =
      m.usage?.meter(reply, user.id, opts.source ?? "download", onChunk) ??
      new Transform({
        transform(chunk: Buffer, _enc, cb) {
          onChunk(chunk.length);
          cb(null, chunk);
        },
      });
    obj.body.on("error", (err) => counter.destroy(err));
    obj.body.pipe(counter);
    counter.once("close", () => obj.body.destroy());
    h.logger.info({ user: user.id, ...logFields, size: length, range: range.kind }, "download");
    finalHeaders();
    return reply.send(counter);
  } catch (err) {
    finish();
    if (isPreconditionFailed(err)) {
      throw new HttpError(
        409,
        "stale_item",
        "the file changed in the bucket since the last scan; rescan the library",
      );
    }
    throw forViewer(err, h, user, file.libraryId);
  }
}
