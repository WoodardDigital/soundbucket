/**
 * Proxied playback reads (PHASE6-SPEC 6a.8). One `read()` serves a byte range of one file: from the
 * block cache where it can, from Google with one coalesced `Range` request per run of missing blocks
 * otherwise, with revalidation, limiter slots, mid-stream resume and cancellation. Errors raised before
 * the first byte are thrown from `read()` so the route can answer with a proper status.
 */
import { Readable } from "node:stream";
import type { Auth } from "../google/client.js";
import type { DriveApi } from "../google/drive.js";
import { GoogleError } from "../google/errors.js";
import type { DriveMetrics } from "../google/metrics.js";
import { HttpError } from "../http/errors.js";
import type { BlockCache, BlockId } from "./blockcache.js";
import type { DriveLimiter } from "./limiter.js";
import type { DriveSync } from "./sync.js";
import type { NodeRow } from "./tree.js";

const REVALIDATE_MS = 60_000;
const DOWNLOAD_CIRCUIT_MS = 3_600_000;
const MAX_RESUMES = 2;
const SEQ_MAP_CAP = 512;
/** How long a probe read waits for an upstream slot before giving up (playback fails fast instead). */
const SLOT_WAIT_MS = 10_000;
const SLOT_POLL_MS = 50;

/** Keep a per-file map bounded: oldest entries go first. */
function capMap<V>(m: Map<string, V>): void {
  while (m.size > SEQ_MAP_CAP) m.delete(m.keys().next().value as string);
}

export interface ReadTarget {
  libraryId: string;
  credentialId: string;
  node: NodeRow;
}

export interface ReaderDeps {
  api: DriveApi;
  sync: DriveSync;
  cache: BlockCache;
  limiter: DriveLimiter;
  metrics?: Pick<DriveMetrics, "streamsActive" | "streamBytes" | "cacheBlocks">;
  now: () => number;
  /** The content of a file changed under us: queue a scoped scan of its folder. */
  onContentChanged?: (libraryId: string, fileId: string) => void;
  /** A file went away (404 or trash) while playing. */
  onFileGone?: (libraryId: string, fileId: string) => void;
}

export const tooManyStreams = () =>
  new HttpError(429, "too_many_streams", "too many streams are open; try again shortly", {
    "retry-after": "3",
  });

export function createReader(d: ReaderDeps) {
  const verifiedAt = new Map<string, number>();
  const quotaUntil = new Map<string, number>();
  const lastEnd = new Map<string, number>();
  const fk = (libraryId: string, fileId: string) => `${libraryId}:${fileId}`;

  /** At most one `files.get` per play start: a changed md5 or size updates the node. */
  async function revalidate(t: ReadTarget, signal?: AbortSignal): Promise<NodeRow> {
    const k = fk(t.libraryId, t.node.fileId);
    const last = verifiedAt.get(k);
    if (last !== undefined && d.now() - last < REVALIDATE_MS) return t.node;
    const auth: Auth = { credentialId: t.credentialId };
    let f: Awaited<ReturnType<DriveApi["getFile"]>>;
    try {
      f = await d.api.getFile(auth, t.node.fileId, "md5Checksum,size,trashed");
    } catch (e) {
      if (e instanceof GoogleError && e.kind === "not_found") {
        d.sync.removeNode(t.libraryId, t.node.fileId);
        d.cache.purgeFile(t.libraryId, t.node.fileId);
        d.onFileGone?.(t.libraryId, t.node.fileId);
      }
      throw e;
    }
    void signal;
    if (f.trashed === true) {
      d.sync.removeNode(t.libraryId, t.node.fileId);
      d.cache.purgeFile(t.libraryId, t.node.fileId);
      d.onFileGone?.(t.libraryId, t.node.fileId);
      throw new GoogleError("not_found", "trashed", 404);
    }
    verifiedAt.delete(k);
    verifiedAt.set(k, d.now());
    capMap(verifiedAt);
    const size = f.size === undefined ? t.node.size : Number(f.size);
    const md5 = f.md5Checksum ?? t.node.md5;
    if (md5 !== t.node.md5 || size !== t.node.size) {
      d.cache.purgeFile(t.libraryId, t.node.fileId);
      d.sync.updateContent(t.libraryId, t.node.fileId, { size, md5 });
      d.onContentChanged?.(t.libraryId, t.node.fileId);
      return { ...t.node, size, md5 };
    }
    return t.node;
  }

  /** Raw upstream bytes `[a, z]`, resuming with `Range: bytes=<sent>-` after a mid-stream failure. */
  async function* upstream(
    t: ReadTarget,
    node: NodeRow,
    a: number,
    z: number,
    signal?: AbortSignal,
  ): AsyncGenerator<Buffer> {
    const auth: Auth = { credentialId: t.credentialId };
    let pos = a;
    let resumes = 0;
    let pinnedEtag: string | undefined;
    while (pos <= z) {
      let res: Awaited<ReturnType<DriveApi["media"]>>;
      try {
        res = await d.api.media(auth, node.fileId, {
          range: `bytes=${pos}-${z}`,
          signal,
          maxBytes: Math.max(node.size ?? 0, z + 1),
        });
      } catch (e) {
        if (e instanceof GoogleError && e.kind === "download_quota") {
          const qk = fk(t.libraryId, node.fileId);
          quotaUntil.delete(qk);
          quotaUntil.set(qk, d.now() + DOWNLOAD_CIRCUIT_MS);
          for (const [key, until] of quotaUntil) if (until <= d.now()) quotaUntil.delete(key);
          capMap(quotaUntil);
        }
        throw e;
      }
      // The fetch is not pinned to a version by Google, so compare what came back with what the cache is
      // keyed by: a different total size or ETag means the file changed under us. Nothing is cached.
      const total = /\/(\d+)$/.exec(String(res.headers["content-range"] ?? ""))?.[1];
      const len = res.status === 200 ? res.headers["content-length"] : undefined;
      const etag = typeof res.headers.etag === "string" ? res.headers.etag : undefined;
      const sizeNow = total ?? (typeof len === "string" ? len : undefined);
      if (
        (sizeNow !== undefined && node.size !== null && Number(sizeNow) !== node.size) ||
        (pinnedEtag !== undefined && etag !== undefined && etag !== pinnedEtag)
      ) {
        res.destroy();
        verifiedAt.delete(fk(t.libraryId, node.fileId));
        d.cache.purgeFile(t.libraryId, node.fileId);
        throw new GoogleError("transient", "version_changed");
      }
      pinnedEtag ??= etag;
      let skip = res.status === 200 ? pos : 0; // a server that ignored Range sends the whole file
      // A client abort must end the read even while it waits for bytes: the transport's body does
      // not always surface an aborted socket as an error.
      const onAbort = () => res.destroy();
      signal?.addEventListener("abort", onAbort, { once: true });
      try {
        for await (const chunk of res.body) {
          let b = chunk as Buffer;
          if (skip > 0) {
            if (b.length <= skip) {
              skip -= b.length;
              continue;
            }
            b = b.subarray(skip);
            skip = 0;
          }
          const need = z - pos + 1;
          if (b.length > need) b = b.subarray(0, need);
          pos += b.length;
          d.metrics?.streamBytes.inc({ source: "upstream" }, b.length);
          yield b;
          if (pos > z) {
            res.destroy();
            return;
          }
        }
      } catch (e) {
        res.destroy();
        if (signal?.aborted) throw e;
        if (e instanceof GoogleError) throw e;
        if (++resumes > MAX_RESUMES) throw new GoogleError("transient", "stream");
        continue;
      } finally {
        signal?.removeEventListener("abort", onAbort);
        res.destroy();
      }
      if (pos <= z) {
        if (signal?.aborted) return;
        if (++resumes > MAX_RESUMES) throw new GoogleError("transient", "short_body");
      }
    }
  }

  async function* body(
    t: ReadTarget,
    node: NodeRow,
    start: number,
    end: number,
    signal: AbortSignal | undefined,
    sequential: boolean,
    wait: boolean,
  ): AsyncGenerator<Buffer> {
    const size = node.size ?? 0;
    const cache = d.cache;
    let release: (() => void) | null = null;
    const slot = async (): Promise<void> => {
      if (release) return;
      release = d.limiter.upstream(t.libraryId);
      // Internal readers (the probe) queue briefly rather than failing against listeners' slots.
      for (let waited = 0; !release && wait && waited < SLOT_WAIT_MS; waited += SLOT_POLL_MS) {
        if (signal?.aborted) break;
        await new Promise((r) => setTimeout(r, SLOT_POLL_MS));
        release = d.limiter.upstream(t.libraryId);
      }
      if (!release) throw tooManyStreams();
    };
    d.metrics?.streamsActive.inc();
    try {
      // Without an md5 a block cannot be tied to a version, so such a file is streamed uncached.
      if (!cache.enabled || node.md5 === null) {
        await slot();
        yield* upstream(t, node, start, end, signal);
        return;
      }
      const B = cache.blockBytes;
      const md5 = node.md5;
      const id = (index: number): BlockId => ({
        libraryId: t.libraryId,
        fileId: node.fileId,
        md5,
        index,
      });
      const first = Math.floor(start / B);
      const last = Math.floor(end / B);
      let b = first;
      while (b <= last) {
        const from = Math.max(start, b * B) - b * B;
        const to = Math.min(end, (b + 1) * B - 1) - b * B;
        const hit = cache.open(id(b), from, to);
        if (hit) {
          d.metrics?.cacheBlocks.inc({ result: "hit" });
          for await (const c of hit) {
            d.metrics?.streamBytes.inc({ source: "cache" }, (c as Buffer).length);
            yield c as Buffer;
          }
          b++;
          continue;
        }
        let r = b;
        while (r < last && !cache.has(id(r + 1))) r++;
        if (r === last && sequential && (r + 1) * B < size && !cache.has(id(r + 1))) r++;
        d.metrics?.cacheBlocks.inc({ result: "miss" }, r - b + 1);
        await slot();
        const a = b * B;
        const z = Math.min((r + 1) * B - 1, size - 1);
        let pos = a;
        let parts: Buffer[] = [];
        let have = 0;
        for await (const chunk of upstream(t, node, a, z, signal)) {
          let off = 0;
          while (off < chunk.length) {
            const blockIdx = Math.floor(pos / B);
            const blockEnd = Math.min((blockIdx + 1) * B, size);
            const take = Math.min(chunk.length - off, blockEnd - pos);
            const piece = chunk.subarray(off, off + take);
            parts.push(piece);
            have += take;
            // The part of this piece the client asked for.
            const lo = Math.max(pos, start);
            const hi = Math.min(pos + take - 1, end);
            if (hi >= lo) yield piece.subarray(lo - pos, hi - pos + 1);
            pos += take;
            off += take;
            if (pos === blockEnd) {
              if (have === blockEnd - blockIdx * B) {
                // Awaited: a block is readable as soon as the bytes that completed it were sent.
                await cache.put(id(blockIdx), Buffer.concat(parts));
              }
              parts = [];
              have = 0;
            }
          }
        }
        b = r + 1;
      }
    } finally {
      (release as (() => void) | null)?.();
      d.metrics?.streamsActive.dec();
    }
  }

  return {
    revalidate,
    /** Serve `[start, end]` (inclusive) of a file. */
    async read(
      t: ReadTarget,
      req: {
        start: number;
        end: number;
        signal?: AbortSignal;
        ifMatch?: string;
        /** Wait for an upstream slot instead of failing with 429 (internal callers only). */
        waitForSlot?: boolean;
      },
    ): Promise<{ body: Readable; length: number; etag: string | null; size: number }> {
      const k = fk(t.libraryId, t.node.fileId);
      const until = quotaUntil.get(k);
      if (until !== undefined) {
        if (d.now() < until) throw new GoogleError("download_quota", "circuit_open");
        quotaUntil.delete(k);
      }
      const node = await revalidate(t, req.signal);
      if (req.ifMatch !== undefined && node.md5 !== null && node.md5 !== req.ifMatch) {
        throw Object.assign(new Error("PreconditionFailed"), {
          name: "PreconditionFailed",
          $metadata: { httpStatusCode: 412 },
        });
      }
      const size = node.size ?? 0;
      const end = Math.min(req.end, size - 1);
      const prev = lastEnd.get(k);
      const sequential = prev !== undefined && prev + 1 === req.start;
      lastEnd.delete(k);
      lastEnd.set(k, end);
      if (lastEnd.size > SEQ_MAP_CAP) lastEnd.delete(lastEnd.keys().next().value as string);
      const length = size === 0 ? 0 : end - req.start + 1;
      if (length === 0) {
        return { body: Readable.from([]), length: 0, etag: node.md5, size };
      }
      const gen = body(t, node, req.start, end, req.signal, sequential, req.waitForSlot === true);
      // Prime: the first chunk surfaces limiter, quota and not-found errors as the HTTP status.
      let primed: IteratorResult<Buffer>;
      try {
        primed = await gen.next();
      } catch (e) {
        await gen.return(undefined).catch(() => undefined);
        throw e;
      }
      async function* rest(): AsyncGenerator<Buffer> {
        try {
          if (!primed.done) yield primed.value;
          for (;;) {
            const n = await gen.next();
            if (n.done) return;
            yield n.value;
          }
        } finally {
          await gen.return(undefined).catch(() => undefined);
        }
      }
      const out = Readable.from(rest(), { objectMode: false });
      // `rest()` never ran if nobody read before the destroy, and then its `finally` never will: end
      // the inner generator (and with it the limiter slot and the upstream request) explicitly.
      out.once("close", () => void gen.return(undefined).catch(() => undefined));
      return { body: out, length, etag: node.md5, size };
    },
    /** Sizes of the per-file bookkeeping maps (tests: they stay bounded). */
    mapSizes: () => ({ verified: verifiedAt.size, quota: quotaUntil.size, lastEnd: lastEnd.size }),
    /** Tests and shutdown. */
    forgetFile(libraryId: string, fileId: string): void {
      verifiedAt.delete(fk(libraryId, fileId));
    },
    quotaCircuitOpen(libraryId: string, fileId: string): boolean {
      const u = quotaUntil.get(fk(libraryId, fileId));
      return u !== undefined && d.now() < u;
    },
  };
}

export type DriveReader = ReturnType<typeof createReader>;
