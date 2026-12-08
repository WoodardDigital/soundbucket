/**
 * Preserve worker and retention sweep (phase 4 spec 4a.8). This is the only code in the project
 * that writes to or deletes from the media bucket, and only in two places: `store.upload` of a copy
 * made here, and `store.delete` of a key recorded in a `files` row this worker created under the
 * podcast library's prefix. Both refuse on a read-only store (`ObjectStore.readOnly`), and neither
 * ever derives a key from a listing or a pattern.
 *
 * The store is the episode's own library's (DRIVE-PODCASTS-SPEC P2): the media bucket for S3
 * libraries, unchanged; the owner's Google Drive for Drive podcast libraries, where "delete" is a
 * move to Drive's bin of a copy this library created. A Drive library that cannot be written right now
 * (disconnected, read-only) is paused: its work stays queued and nothing calls Google for it.
 */
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, mkdtemp, rm, stat, statfs } from "node:fs/promises";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { and, asc, eq, inArray, isNull, lte, or, type SQL, sql } from "drizzle-orm";
import { immediate } from "../db/client.js";
import { episodes, fileHashes, files, items, libraries, podcasts, users } from "../db/schema.js";
import { ReadOnlyViolationError } from "../storage/s3.js";
import { usedBytes } from "../uploads/quota.js";
import { DAY_MS, DEFAULT_DOWNLOAD_LIMITS, errText, MB, type PodcastEnv } from "./env.js";
import {
  audioNaming,
  extractAudio,
  isPlayableCodec,
  type LocalProbe,
  probeLocal,
} from "./extract.js";
import {
  assertSafeKey,
  buildPreserveKey,
  decideRetention,
  withCollisionSuffix,
} from "./retention.js";
import { FetchError } from "./safe-fetch.js";
import { hostForLog } from "./ssrf.js";
import {
  PodcastStorageFullError,
  type PodcastStore,
  PodcastStoreUnavailableError,
  PodcastTrashRefusedError,
  podcastStoreFor,
} from "./store.js";

const MAX_ATTEMPTS = 5;

/** SHA-256 (hex) of a local file, streamed. */
async function hashFile(path: string): Promise<string> {
  const h = createHash("sha256");
  for await (const chunk of createReadStream(path)) h.update(chunk as Buffer);
  return h.digest("hex");
}
/** A paused Drive library's episode waits this long before it is looked at again. */
const PAUSED_RETRY_MS = 10 * 60_000;
const MAX_COLLISIONS = 50;
const GiB = 1024 * MB;

class PreserveFailure extends Error {
  constructor(
    readonly code:
      | "too_large"
      | "not_audio"
      | "unsupported_audio_codec"
      | "storage_full"
      | "duration_mismatch"
      | "failed",
    readonly terminal: boolean,
    readonly detail = "",
  ) {
    super(code);
  }
}

/**
 * A failure raised by an acquirer (the YouTube backends). `deferUntil` means the problem is the
 * source, not this episode (a bot check, a rate limit): the episode goes back to the queue at that
 * time and no attempt is spent.
 */
export class AcquireFailure extends Error {
  constructor(
    readonly code: string,
    readonly terminal: boolean,
    readonly deferUntil?: number,
  ) {
    super(code);
    this.name = "AcquireFailure";
  }
}

export interface AcquireContext {
  episodeId: string;
  /** Private, empty job directory; the acquirer writes its file here. */
  dir: string;
  /** Size cap of the file. */
  maxBytes: number;
  keepVideo: boolean;
}

/** What acquiring produced: a local file, or "a worker has it, look again at `retryAt`". */
export type Acquired = { kind: "file"; path: string } | { kind: "pending"; retryAt: number };

/** The acquire step of a non-RSS episode (YouTube). Throws `AcquireFailure`. */
export type EpisodeAcquirer = (ctx: AcquireContext) => Promise<Acquired>;
/** Returns the acquirer of an episode that is not fetched from its enclosure URL, else null. */
export type AcquirerLookup = (episodeId: string) => EpisodeAcquirer | null;

export interface PreserveOptions {
  /** Free space kept after a download (default 1 GiB). Tests lower it. */
  headroomBytes?: number;
}

export function createPreserve(env: PodcastEnv, opts: PreserveOptions = {}) {
  const { db } = env;
  const headroom = opts.headroomBytes ?? GiB;
  const work = join(env.dirs.tmp, "podcasts");
  const graceMs = env.cfg.retentionGraceHours * 3_600_000;
  let current: Promise<void> | null = null;
  let again = false;
  let warnedReadOnly = false;
  let acquirerFor: AcquirerLookup = () => null;

  // --- queueing ---------------------------------------------------------------------------------

  /** Interrupted `running` episodes go back to `queued` (startup recovery). */
  function recoverInterrupted(): number {
    return db
      .update(episodes)
      .set({ preserveState: "queued" })
      .where(eq(episodes.preserveState, "running"))
      .run().changes;
  }

  /**
   * Queue the newest `n` existing episodes of a feed that the retention policy would keep and that
   * have no copy yet (the explicit "also keep the latest N existing episodes").
   */
  function backfill(itemId: string, n: number): number {
    if (n <= 0) return 0;
    const pod = db
      .select({ kind: podcasts.retentionKind, value: podcasts.retentionValue })
      .from(podcasts)
      .where(eq(podcasts.itemId, itemId))
      .get();
    if (!pod) return 0;
    const all = db
      .select({
        id: episodes.id,
        pubDate: episodes.pubDate,
        fileId: episodes.fileId,
        state: episodes.preserveState,
      })
      .from(episodes)
      .where(eq(episodes.podcastItemId, itemId))
      .orderBy(sql`${episodes.pubDate} DESC`, episodes.id)
      .all();
    const now = env.now();
    let eligible = all;
    if (pod.kind === "last_n" && pod.value !== null) eligible = all.slice(0, pod.value);
    else if (pod.kind === "days" && pod.value !== null) {
      const cutoff = now - pod.value * DAY_MS;
      eligible = all.filter((e) => e.pubDate >= cutoff);
    }
    const ids = eligible
      .filter((e) => e.fileId === null && (e.state === "none" || e.state === "failed"))
      .slice(0, n)
      .map((e) => e.id);
    if (ids.length === 0) return 0;
    db.update(episodes)
      .set({
        preserveState: "queued",
        preserveAttempts: 0,
        preserveNextAt: now,
        preserveError: null,
      })
      .where(inArray(episodes.id, ids))
      .run();
    return ids.length;
  }

  /** Put one episode (no healthy copy) in the queue: a pin, or a retry. */
  function queueEpisode(episodeId: string): void {
    db.update(episodes)
      .set({
        preserveState: "queued",
        preserveAttempts: 0,
        preserveNextAt: env.now(),
        preserveError: null,
      })
      .where(and(eq(episodes.id, episodeId), isNull(episodes.fileId)))
      .run();
  }

  /** A feed refresh retries episodes that exhausted their attempts. */
  function retryFailed(itemId: string): void {
    db.update(episodes)
      .set({
        preserveState: "queued",
        preserveAttempts: 0,
        preserveNextAt: env.now(),
        preserveError: null,
      })
      .where(
        and(
          eq(episodes.podcastItemId, itemId),
          eq(episodes.preserveState, "failed"),
          isNull(episodes.fileId),
          or(
            eq(episodes.pinned, true),
            sql`(SELECT storage_mode FROM podcasts WHERE item_id = ${episodes.podcastItemId}) = 'preserve'`,
          ),
        ),
      )
      .run();
  }

  // --- the worker -------------------------------------------------------------------------------

  /** Queued work counts only for a pinned episode or a feed that preserves (stream mode never writes). */
  const wanted = or(
    eq(episodes.pinned, true),
    sql`(SELECT storage_mode FROM podcasts WHERE item_id = ${episodes.podcastItemId}) = 'preserve'`,
  );

  /** The library of an episode's show (SQL). */
  const libraryOf = sql`(SELECT library_id FROM items WHERE id = ${episodes.podcastItemId})`;
  const driveLibraries = sql`(SELECT id FROM libraries WHERE storage_type = 'gdrive')`;
  /** Episodes of S3 (bucket) libraries only. */
  const inBucket = sql`${libraryOf} NOT IN ${driveLibraries}`;

  /** Stores that cannot be written now: the bucket (read-only), and paused Drive podcast libraries. */
  function blockedStores(): { bucket: boolean; drive: string[] } {
    const drive = db
      .select({ id: libraries.id })
      .from(libraries)
      .where(and(eq(libraries.storageType, "gdrive"), eq(libraries.kind, "podcast")))
      .all()
      .map((r) => r.id)
      .filter((id) => podcastStoreFor(env, id, "gdrive").readOnly);
    return { bucket: env.store.readOnly, drive };
  }

  /** Only episodes whose library's store can be written now (undefined: no restriction). */
  function writableOnly(b: { bucket: boolean; drive: string[] }): SQL | undefined {
    const conds: SQL[] = [];
    if (b.bucket) conds.push(sql`${libraryOf} IN ${driveLibraries}`);
    if (b.drive.length > 0) {
      conds.push(
        sql`${libraryOf} NOT IN (${sql.join(
          b.drive.map((id) => sql`${id}`),
          sql`, `,
        )})`,
      );
    }
    return conds.length > 0 ? and(...conds) : undefined;
  }

  function pickDue(
    limit: number,
    busy: ReadonlySet<string> = new Set(),
  ): { id: string; host: string }[] {
    const rows = db
      .select({ id: episodes.id, url: episodes.enclosureUrl })
      .from(episodes)
      .where(
        and(
          eq(episodes.preserveState, "queued"),
          or(isNull(episodes.preserveNextAt), lte(episodes.preserveNextAt, env.now())),
          wanted,
          writableOnly(blockedStores()),
        ),
      )
      .orderBy(asc(episodes.preserveNextAt), asc(episodes.firstSeenAt))
      .limit(50)
      .all();
    const hosts = new Set<string>(busy);
    const out: { id: string; host: string }[] = [];
    for (const r of rows) {
      const host = hostForLog(r.url);
      if (hosts.has(host)) continue; // one per host
      hosts.add(host);
      out.push({ id: r.id, host });
      if (out.length >= limit) break;
    }
    return out;
  }

  const hasQueuedDue = (where?: SQL): boolean =>
    db
      .select({ id: episodes.id })
      .from(episodes)
      .where(
        and(
          eq(episodes.preserveState, "queued"),
          or(isNull(episodes.preserveNextAt), lte(episodes.preserveNextAt, env.now())),
          wanted,
          where,
        ),
      )
      .limit(1)
      .get() !== undefined;

  async function loop(): Promise<void> {
    if (!env.cfg.enabled) return;
    if (env.store.readOnly) {
      // Nothing is downloaded and nothing is attempted; the episodes stay queued.
      if (hasQueuedDue(inBucket)) {
        if (!warnedReadOnly) {
          env.logger.warn(
            "podcast preserve is queued but the media bucket is read-only (SB_S3_READ_ONLY); nothing is downloaded",
          );
          warnedReadOnly = true;
        }
        env.metrics.podcastPreserve.inc({ outcome: "read_only" });
      }
      // Drive podcast libraries have their own store; anything else waits.
      if (!hasQueuedDue(writableOnly(blockedStores()))) return;
    } else warnedReadOnly = false;
    // A pool, not batches: one slow download never holds back the other slots.
    const inflight = new Map<Promise<void>, string>();
    for (;;) {
      const room = env.cfg.preserveConcurrency - inflight.size;
      const batch = room > 0 ? pickDue(room, new Set(inflight.values())) : [];
      for (const b of batch) {
        const p: Promise<void> = processEpisode(b.id)
          .catch((e) => env.logger.error({ err: errText(e) }, "podcast preserve episode crashed"))
          .finally(() => inflight.delete(p));
        inflight.set(p, b.host);
      }
      if (inflight.size === 0) return;
      await Promise.race(inflight.keys());
    }
  }

  /** Run the queue until empty. Calls made while it runs trigger one more round afterwards. */
  function runWorker(): Promise<void> {
    if (current) {
      again = true;
      return current;
    }
    current = (async () => {
      try {
        do {
          again = false;
          await loop();
        } while (again);
      } finally {
        current = null;
      }
    })();
    return current;
  }

  function kick(): void {
    runWorker().catch((e) =>
      env.logger.error({ err: errText(e) }, "podcast preserve worker failed"),
    );
  }

  async function idle(): Promise<void> {
    while (current) await current;
  }

  // --- one episode ------------------------------------------------------------------------------

  /** The episode with what the finish step needs (show, library, storage), or undefined. */
  function loadRow(id: string) {
    return db
      .select({
        ep: episodes,
        libraryId: items.libraryId,
        showTitle: items.title,
        keepVideo: podcasts.keepVideo,
        mode: podcasts.storageMode,
        addedBy: podcasts.addedBy,
        prefix: libraries.prefix,
        storageType: libraries.storageType,
      })
      .from(episodes)
      .innerJoin(items, eq(items.id, episodes.podcastItemId))
      .innerJoin(podcasts, eq(podcasts.itemId, episodes.podcastItemId))
      .innerJoin(libraries, eq(libraries.id, items.libraryId))
      .where(eq(episodes.id, id))
      .get();
  }
  type Row = NonNullable<ReturnType<typeof loadRow>>;

  /** Does `bytes` more still fit the adder's allowance? Admins, unattributed feeds and Drive: always. */
  function fitsFor(row: Row) {
    // Copies in Drive use the owner's Google storage, not this server's allowance (P2).
    const onDrive = row.storageType === "gdrive";
    return (reader: Parameters<typeof usedBytes>[0], bytes: number): boolean => {
      if (onDrive) return true;
      if (!row.addedBy) return true;
      const u = db.select().from(users).where(eq(users.id, row.addedBy)).get();
      if (!u || u.isAdmin) return true;
      return usedBytes(reader, u.id) + bytes <= u.maxStorageBytes;
    };
  }

  async function processEpisode(id: string): Promise<void> {
    const row = loadRow(id);
    if (row?.ep.preserveState !== "queued") return;
    const store = podcastStoreFor(env, row.libraryId, row.storageType);
    const fits = fitsFor(row);
    const ep = row.ep;
    if (!ep.pinned && row.mode !== "preserve") {
      // The feed switched to stream (or the pin went) while this was queued: no bucket write.
      db.update(episodes)
        .set({ preserveState: "none", preserveNextAt: null, preserveAttempts: 0 })
        .where(and(eq(episodes.id, id), isNull(episodes.fileId)))
        .run();
      return;
    }
    const attempts = ep.preserveAttempts + 1;
    db.update(episodes)
      .set({ preserveState: "running", preserveAttempts: attempts })
      .where(eq(episodes.id, id))
      .run();
    await mkdir(work, { recursive: true });
    // Private, empty work directory for this job (ffmpeg and ffprobe only ever see this).
    const dir = await mkdtemp(join(work, "job-"));
    try {
      // 0. the adder's storage allowance (known size first, so a full allowance downloads nothing)
      if (!fits(db, ep.enclosureSize ?? 0)) throw new PreserveFailure("storage_full", true);
      // 1. free space
      const need = Math.max(ep.enclosureSize ?? 0, 64 * MB) + headroom;
      const fs = await statfs(work).catch(() => null);
      if (fs && fs.bavail * fs.bsize < need) {
        db.update(episodes)
          .set({
            preserveState: "queued",
            preserveAttempts: attempts - 1,
            preserveNextAt: env.now() + 10 * 60_000,
          })
          .where(eq(episodes.id, id))
          .run();
        env.logger.warn("podcast preserve postponed: not enough free space in tmp");
        return;
      }
      // 2. acquire: the enclosure download (RSS), or the episode's own acquirer (YouTube)
      const cap = env.cfg.maxEpisodeMb * MB;
      const acquired = await acquire(ep, row.keepVideo, dir, cap);
      if (acquired.kind === "pending") {
        // A remote worker holds the job: the episode stays queued, looked at again later.
        db.update(episodes)
          .set({
            preserveState: "queued",
            preserveAttempts: attempts - 1,
            preserveNextAt: acquired.retryAt,
          })
          .where(eq(episodes.id, id))
          .run();
        return;
      }
      await finishPreserve({
        id,
        ep,
        row,
        store,
        fits,
        dir,
        part: acquired.path,
      });
    } catch (e) {
      handleFailure(id, attempts, e);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  interface FinishArgs {
    id: string;
    ep: typeof episodes.$inferSelect;
    row: {
      libraryId: string;
      showTitle: string;
      keepVideo: boolean;
      prefix: string;
    };
    store: PodcastStore;
    fits: (reader: Parameters<typeof usedBytes>[0], bytes: number) => boolean;
    dir: string;
    /** The acquired local file. */
    part: string;
    /** When known (a worker's upload), the probed duration must be close to it. */
    expectedDurationMs?: number | null;
  }

  /**
   * The finish step (after acquire): probe, optional audio extraction, key and collision check,
   * upload, `files` row and episode commit. Shared by every acquisition path. An upload this run made
   * and could not record is removed before the error propagates.
   */
  async function finishPreserve(a: FinishArgs): Promise<void> {
    const { id, ep, row, store, fits, dir, part } = a;
    // Set once this worker has uploaded `key`: the only object it may delete on failure.
    let uploadedKey: string | null = null;
    try {
      // 3. probe the local file
      // The container is pinned from the magic bytes and the enclosure class; a mismatch is refused.
      const klass = ep.mediaKind === "video" ? "video" : "audio";
      const probe = await probeLocal(part, env.tools, klass);
      // An HTML error page saved as .mp3 stops here.
      if (!probe?.hasAudio || !(probe.durationMs && probe.durationMs > 0)) {
        throw new PreserveFailure("not_audio", true);
      }
      const want = a.expectedDurationMs ?? null;
      if (want !== null && want > 0) {
        // Untrusted input: a worker could hand over some other, shorter or longer, file.
        const tolerance = Math.max(15_000, want * 0.1);
        if (Math.abs(probe.durationMs - want) > tolerance) {
          throw new PreserveFailure(
            "duration_mismatch",
            false,
            "duration differs from the video's",
          );
        }
      }
      const videoContainer = ep.mediaKind === "video" && probe.hasVideo;
      // Video containers are judged after extraction (or kept as is); audio files must be playable.
      if (!videoContainer && !isPlayableCodec(probe.audioCodec)) {
        throw new PreserveFailure("not_audio", true);
      }
      let finalPath = part;
      let ext: string;
      let mime: string;
      let finalProbe: LocalProbe = probe;
      if (videoContainer) {
        if (row.keepVideo) {
          // Stored as is, faithful to the publisher's file.
          ext = /\.m4v(\?|$)/i.test(ep.enclosureUrl) ? "m4v" : "mp4";
          mime = "video/mp4";
        } else {
          // 4. audio-only remux of the local file
          const out = await extractAudio(part, finalProbe, dir, env.tools);
          if (!out.ok) {
            throw new PreserveFailure(
              out.reason === "unsupported_audio_codec" ? "unsupported_audio_codec" : "failed",
              out.reason === "unsupported_audio_codec",
              out.reason,
            );
          }
          finalPath = out.path;
          ext = out.ext;
          mime = out.mime;
          const again2 = await probeLocal(out.path, env.tools, "audio");
          if (!again2 || !(again2.durationMs && again2.durationMs > 0)) {
            throw new PreserveFailure("not_audio", true);
          }
          finalProbe = again2;
        }
      } else {
        const n = audioNaming(finalProbe);
        ext = n.ext;
        mime = n.mime;
      }
      // 5. key, collision check, upload, verify, record
      const baseKey = buildPreserveKey({
        prefix: row.prefix,
        showTitle: row.showTitle,
        podcastId: ep.podcastItemId,
        pubDate: ep.pubDate,
        episodeTitle: ep.title,
        episodeId: ep.id,
        ext,
      });
      let key = baseKey;
      for (let n = 2; ; n++) {
        const exists = await store.head(key);
        const known = db
          .select({ id: files.id })
          .from(files)
          .where(and(eq(files.libraryId, row.libraryId), eq(files.key, key)))
          .get();
        if (!exists && !known) break;
        if (n > MAX_COLLISIONS) throw new PreserveFailure("failed", false, "key collisions");
        key = withCollisionSuffix(baseKey, n);
      }
      assertSafeKey(key, row.prefix);
      const localSize = (await stat(finalPath)).size;
      if (!fits(db, localSize)) throw new PreserveFailure("storage_full", true);
      // Of the exact bytes about to be stored (after any audio extraction); skip segments and
      // later analysis key on it (YOUTUBE-ADSKIP-SPEC D2).
      const sha256 = await hashFile(finalPath);
      await store.upload(key, finalPath, { contentType: mime });
      uploadedKey = key; // the key was free a moment ago (head + files check), so this object is ours
      const head = await store.head(key);
      if (!head) throw new PreserveFailure("failed", false, "upload not visible");
      const t = env.now();
      const fileId = randomUUID();
      const committed = immediate(db, (tx): "ok" | "gone" | "unwanted" | "full" => {
        const cur = tx
          .select({
            pinned: episodes.pinned,
            mode: podcasts.storageMode,
            state: episodes.preserveState,
          })
          .from(episodes)
          .innerJoin(podcasts, eq(podcasts.itemId, episodes.podcastItemId))
          .where(eq(episodes.id, id))
          .get();
        if (!cur) return "gone"; // the show was removed meanwhile
        if (!cur.pinned && cur.mode !== "preserve") {
          tx.update(episodes)
            .set({ preserveState: "none", preserveNextAt: null, preserveAttempts: 0 })
            .where(eq(episodes.id, id))
            .run();
          return "unwanted"; // switched to stream mid-download
        }
        // Another download for the same adder may have used the room meanwhile (checked in the
        // write transaction, so two workers cannot both slip under the limit).
        if (!fits(tx, head.size)) return "full";
        const old = tx
          .select({ fileId: episodes.fileId })
          .from(episodes)
          .where(eq(episodes.id, id))
          .get()?.fileId;
        if (old) {
          tx.update(episodes).set({ fileId: null }).where(eq(episodes.id, id)).run();
          tx.delete(files).where(eq(files.id, old)).run();
        }
        tx.insert(files)
          .values({
            id: fileId,
            libraryId: row.libraryId,
            key,
            etag: head.etag ? head.etag.replace(/^"+|"+$/g, "") : null,
            size: head.size,
            lastModified: head.lastModified?.getTime() ?? null,
            mime,
            durationMs: finalProbe.durationMs,
            codec: finalProbe.audioCodec,
            bitrate: finalProbe.bitrate,
            sampleRate: finalProbe.sampleRate,
            channels: finalProbe.channels,
            probeStatus: "ok",
            probedAt: t,
            probeAttemptedAt: t,
            firstSeenAt: t,
          })
          .run();
        tx.insert(fileHashes).values({ fileId, sha256, createdAt: t }).run();
        tx.update(episodes)
          .set({
            fileId,
            durationMs: finalProbe.durationMs,
            preserveState: "done",
            preserveError: null,
            preserveNextAt: null,
            retentionExpiredAt: null,
            updatedAt: t,
          })
          .where(eq(episodes.id, id))
          .run();
        return "ok";
      });
      if (committed === "ok") {
        uploadedKey = null;
        env.metrics.podcastPreserve.inc({ outcome: "ok" });
      } else {
        // Nothing records the object, so remove what this run just uploaded (and only that).
        await deleteOwnUpload(store, uploadedKey);
        uploadedKey = null;
        if (committed === "full") throw new PreserveFailure("storage_full", true);
        env.logger.info(
          { outcome: committed },
          "podcast preserve dropped: episode no longer wanted",
        );
      }
    } catch (e) {
      // A failed commit (or anything after the upload) leaves an unreferenced object: remove it.
      if (uploadedKey !== null) await deleteOwnUpload(store, uploadedKey);
      throw e;
    }
  }

  /**
   * A file acquired elsewhere and uploaded to this server (the remote worker): run the same finish
   * step as a local download, with the same untrusted-input checks (probe, codec, size cap, and the
   * duration against what YouTube said). The episode is claimed (`queued` to `running`) atomically, so
   * the worker loop and this call can never both finish it. Failures follow `handleFailure`.
   */
  async function finishUploaded(a: {
    episodeId: string;
    path: string;
    expectedDurationMs: number | null;
    maxBytes: number;
  }): Promise<
    | { ok: true }
    | { ok: false; code: string; terminal: boolean; reason: "failed" | "busy" | "gone" }
  > {
    const row = loadRow(a.episodeId);
    if (!row) return { ok: false, code: "gone", terminal: true, reason: "gone" };
    const claimed = db
      .update(episodes)
      .set({ preserveState: "running", preserveAttempts: row.ep.preserveAttempts + 1 })
      .where(and(eq(episodes.id, a.episodeId), eq(episodes.preserveState, "queued")))
      .run().changes;
    if (claimed === 0) {
      // Being finished by the loop right now: try again later. Anything else: no longer wanted.
      return row.ep.preserveState === "running"
        ? { ok: false, code: "busy", terminal: false, reason: "busy" }
        : { ok: false, code: "gone", terminal: true, reason: "gone" };
    }
    const attempts = row.ep.preserveAttempts + 1;
    await mkdir(work, { recursive: true });
    const dir = await mkdtemp(join(work, "job-"));
    try {
      if (!row.ep.pinned && row.mode !== "preserve") {
        db.update(episodes)
          .set({ preserveState: "none", preserveNextAt: null, preserveAttempts: 0 })
          .where(and(eq(episodes.id, a.episodeId), isNull(episodes.fileId)))
          .run();
        return { ok: false, code: "unwanted", terminal: true, reason: "gone" };
      }
      if ((await stat(a.path)).size > a.maxBytes) throw new PreserveFailure("too_large", true);
      await finishPreserve({
        id: a.episodeId,
        ep: row.ep,
        row,
        store: podcastStoreFor(env, row.libraryId, row.storageType),
        fits: fitsFor(row),
        dir,
        part: a.path,
        expectedDurationMs: a.expectedDurationMs,
      });
      return { ok: true };
    } catch (e) {
      handleFailure(a.episodeId, attempts, e);
      const st = db
        .select({ state: episodes.preserveState, code: episodes.preserveError })
        .from(episodes)
        .where(eq(episodes.id, a.episodeId))
        .get();
      return {
        ok: false,
        code: st?.code ?? "failed",
        terminal: st?.state === "failed",
        reason: "failed",
      };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  /** Step 2 for one episode: the strategy by where its bytes come from. */
  async function acquire(
    ep: typeof episodes.$inferSelect,
    keepVideo: boolean,
    dir: string,
    cap: number,
  ): Promise<Acquired> {
    const special = acquirerFor(ep.id);
    if (special) return special({ episodeId: ep.id, dir, maxBytes: cap, keepVideo });
    const part = join(dir, `${randomUUID()}.part`);
    const limits = { ...DEFAULT_DOWNLOAD_LIMITS, ...env.downloadLimits };
    const res = await env.fetch({
      url: ep.enclosureUrl,
      purpose: "preserve",
      maxBytes: cap,
      decode: false,
      totalTimeoutMs: limits.totalTimeoutMs,
      minBytesPerSec: limits.minBytesPerSec,
      throughputWindowMs: limits.throughputWindowMs,
    });
    if (res.status !== 200) {
      res.destroy();
      throw new PreserveFailure("failed", false, `HTTP ${res.status}`);
    }
    await pipeline(res.body, createWriteStream(part));
    return { kind: "file", path: part };
  }

  /** Delete a key this worker uploaded in this very run and never recorded. */
  async function deleteOwnUpload(store: PodcastStore, key: string | null): Promise<void> {
    if (key === null) return;
    try {
      await store.delete(key);
    } catch (e) {
      env.logger.error(
        { err: errText(e) },
        "podcast preserve: could not remove an unrecorded upload",
      );
    }
  }

  function handleFailure(id: string, attempts: number, e: unknown): void {
    if (e instanceof ReadOnlyViolationError) {
      // Not an attempt: the bucket became read-only underneath us.
      db.update(episodes)
        .set({ preserveState: "queued", preserveAttempts: attempts - 1 })
        .where(eq(episodes.id, id))
        .run();
      env.metrics.podcastPreserve.inc({ outcome: "read_only" });
      return;
    }
    if (e instanceof PodcastStoreUnavailableError) {
      // Not an attempt either: the Drive library is paused (disconnected or read-only). It is looked
      // at again later, not in a loop, so Google is not hammered.
      db.update(episodes)
        .set({
          preserveState: "queued",
          preserveAttempts: attempts - 1,
          preserveNextAt: env.now() + PAUSED_RETRY_MS,
        })
        .where(eq(episodes.id, id))
        .run();
      env.metrics.podcastPreserve.inc({ outcome: "read_only" });
      env.logger.info(
        { reason: e.reason },
        "podcast preserve paused: Google Drive is not writable",
      );
      return;
    }
    if (e instanceof AcquireFailure && e.deferUntil !== undefined) {
      // The source is blocked or rate limiting, not this episode: wait, spend no attempt.
      db.update(episodes)
        .set({
          preserveState: "queued",
          preserveAttempts: attempts - 1,
          preserveError: e.code,
          preserveNextAt: e.deferUntil,
        })
        .where(eq(episodes.id, id))
        .run();
      env.metrics.podcastPreserve.inc({ outcome: e.code });
      env.logger.info({ code: e.code }, "podcast preserve deferred");
      return;
    }
    let code: string;
    let terminal = false;
    if (e instanceof PodcastStorageFullError) {
      code = "storage_full";
      terminal = true;
    } else if (e instanceof PreserveFailure || e instanceof AcquireFailure) {
      code = e.code;
      terminal = e.terminal;
    } else if (e instanceof FetchError) {
      code = e.code === "too_large" ? "too_large" : `fetch_${e.code}`;
      terminal = e.code === "too_large" || e.code === "blocked_url" || e.code === "blocked_address";
    } else {
      code = "failed";
    }
    const final = terminal || attempts >= MAX_ATTEMPTS;
    const delay = Math.min(2 ** attempts * 60_000, 6 * 3_600_000);
    db.update(episodes)
      .set(
        final
          ? { preserveState: "failed", preserveError: code, preserveNextAt: null }
          : { preserveState: "queued", preserveError: code, preserveNextAt: env.now() + delay },
      )
      .where(eq(episodes.id, id))
      .run();
    const outcome =
      code === "too_large" || code === "not_audio" || code === "unsupported_audio_codec"
        ? code
        : "failed";
    env.metrics.podcastPreserve.inc({ outcome });
    env.logger.warn({ code, attempts, final }, "podcast preserve attempt failed");
  }

  // --- retention --------------------------------------------------------------------------------

  /** Set or clear `retention_expired_at` for a feed; returns the ids whose grace has passed. */
  function evaluateFeed(itemId: string): string[] {
    const d = decideFor(itemId);
    if (!d) return [];
    const now = env.now();
    if (d.expire.length > 0 || d.clear.length > 0) {
      immediate(db, (tx) => {
        if (d.expire.length > 0) {
          tx.update(episodes)
            .set({ retentionExpiredAt: now })
            .where(inArray(episodes.id, d.expire))
            .run();
        }
        if (d.clear.length > 0) {
          tx.update(episodes)
            .set({ retentionExpiredAt: null })
            .where(inArray(episodes.id, d.clear))
            .run();
        }
      });
    }
    return d.purge;
  }

  /** The retention decision for a feed from the current rows (read only). Null: no such show. */
  function decideFor(itemId: string): ReturnType<typeof decideRetention> | null {
    const pod = db
      .select({
        mode: podcasts.storageMode,
        kind: podcasts.retentionKind,
        value: podcasts.retentionValue,
      })
      .from(podcasts)
      .where(eq(podcasts.itemId, itemId))
      .get();
    if (!pod) return null;
    const eps = db
      .select({
        id: episodes.id,
        pubDate: episodes.pubDate,
        pinned: episodes.pinned,
        fileId: episodes.fileId,
        exp: episodes.retentionExpiredAt,
      })
      .from(episodes)
      .where(eq(episodes.podcastItemId, itemId))
      .all();
    return decideRetention(
      eps.map((e) => ({
        id: e.id,
        pubDate: e.pubDate,
        pinned: e.pinned,
        hasCopy: e.fileId !== null,
        retentionExpiredAt: e.exp,
      })),
      { mode: pod.mode, kind: pod.kind, value: pod.value },
      env.now(),
      graceMs,
    );
  }

  /** Mark a preserved object that has gone missing: fall back to the enclosure, re-queue if preserving. */
  function markMissing(episodeId: string): void {
    const row = db
      .select({
        fileId: episodes.fileId,
        attempts: episodes.preserveAttempts,
        mode: podcasts.storageMode,
      })
      .from(episodes)
      .innerJoin(podcasts, eq(podcasts.itemId, episodes.podcastItemId))
      .where(eq(episodes.id, episodeId))
      .get();
    if (!row?.fileId) return;
    const t = env.now();
    immediate(db, (tx) => {
      tx.update(files)
        .set({ missingSince: t })
        .where(eq(files.id, row.fileId as string))
        .run();
      if (row.mode === "preserve" && row.attempts < MAX_ATTEMPTS) {
        // The old row stays (marked missing) until the new copy replaces it; attempts are counted
        // so a bucket that keeps losing objects cannot loop forever.
        tx.update(episodes)
          .set({ preserveState: "queued", preserveNextAt: t, preserveAttempts: row.attempts + 1 })
          .where(eq(episodes.id, episodeId))
          .run();
      }
    });
    kick();
  }

  /** Delete one expired copy: the key from the episode's own `files` row, inside the library prefix. */
  async function purgeCopy(episodeId: string): Promise<boolean> {
    const row = db
      .select({
        fileId: episodes.fileId,
        itemId: episodes.podcastItemId,
        key: files.key,
        etag: files.etag,
        size: files.size,
        fileLibrary: files.libraryId,
        itemLibrary: items.libraryId,
        prefix: libraries.prefix,
        storageType: libraries.storageType,
      })
      .from(episodes)
      .innerJoin(files, eq(files.id, episodes.fileId))
      .innerJoin(items, eq(items.id, episodes.podcastItemId))
      .innerJoin(libraries, eq(libraries.id, items.libraryId))
      .where(eq(episodes.id, episodeId))
      .get();
    if (!row?.fileId) return false;
    try {
      if (row.fileLibrary !== row.itemLibrary) throw new Error("file belongs to another library");
      assertSafeKey(row.key, row.prefix);
    } catch {
      env.logger.error(
        { episodeId },
        "podcast retention refused: recorded key is outside the library prefix",
      );
      return false;
    }
    const fileId = row.fileId;
    // 1. Claim, atomically and before any bucket call: re-check against the rows as they are now
    //    (pin, policy, grace, same file) and detach the copy. A pin that lands after this point
    //    sees an episode without a copy and queues a fresh one, so nothing is left pinned and bare.
    const claimed = immediate(db, (tx) => {
      const cur = tx
        .select({
          fileId: episodes.fileId,
          pinned: episodes.pinned,
          exp: episodes.retentionExpiredAt,
          state: episodes.preserveState,
          attempts: episodes.preserveAttempts,
        })
        .from(episodes)
        .where(eq(episodes.id, episodeId))
        .get();
      if (!cur || cur.fileId !== fileId || cur.pinned) return null;
      const d = decideFor(row.itemId);
      if (!d?.purge.includes(episodeId)) return null;
      const n = tx
        .update(episodes)
        .set({
          fileId: null,
          preserveState: "none",
          retentionExpiredAt: null,
          preserveAttempts: 0,
          preserveNextAt: null,
          updatedAt: env.now(),
        })
        .where(
          and(eq(episodes.id, episodeId), eq(episodes.fileId, fileId), eq(episodes.pinned, false)),
        )
        .run().changes;
      return n === 1 ? cur : null;
    });
    if (!claimed) return false;
    // 2. Delete only the object that is still the one this app recorded (same etag and size).
    const store = podcastStoreFor(env, row.itemLibrary, row.storageType);
    let deleted = false;
    try {
      const present = await store.head(row.key);
      if (present) {
        const etag = present.etag ? present.etag.replace(/^"+|"+$/g, "") : null;
        const same = present.size === row.size && (row.etag === null || etag === row.etag);
        if (same) {
          try {
            await store.delete(row.key);
            deleted = true;
          } catch (e) {
            // Drive: the recorded file is not this library's copy (marks gone): never trashed.
            if (!(e instanceof PodcastTrashRefusedError)) throw e;
            env.logger.warn(
              { episodeId },
              "podcast retention: the recorded file is not this library's copy; left in place, record dropped",
            );
          }
        } else {
          env.logger.warn(
            { episodeId },
            "podcast retention: the object at the recorded key was replaced; left in place, record dropped",
          );
        }
      }
    } catch (e) {
      // Nothing was deleted: put the copy back as it was, unless something re-queued the episode.
      immediate(db, (tx) => {
        tx.update(episodes)
          .set({
            fileId,
            retentionExpiredAt: claimed.exp,
            preserveState: claimed.state,
            preserveAttempts: claimed.attempts,
          })
          .where(
            and(
              eq(episodes.id, episodeId),
              isNull(episodes.fileId),
              eq(episodes.preserveState, "none"),
            ),
          )
          .run();
      });
      throw e;
    }
    // 3. The record of the copy goes (deleted, already gone, or replaced by someone else's file).
    db.delete(files).where(eq(files.id, fileId)).run();
    if (deleted) env.metrics.podcastRetentionDeleted.inc();
    return deleted;
  }

  /** Evaluate every feed with copies and delete what is past its grace. Skipped on a read-only bucket. */
  async function sweep(): Promise<{ deleted: number }> {
    if (!env.cfg.enabled) return { deleted: 0 };
    const feeds = db
      .selectDistinct({ id: episodes.podcastItemId })
      .from(episodes)
      .where(sql`${episodes.fileId} IS NOT NULL`)
      .all();
    const purge: string[] = [];
    for (const f of feeds) purge.push(...evaluateFeed(f.id));
    if (purge.length === 0) return { deleted: 0 };
    // Which library (and store) each copy is in: Drive podcast libraries have their own store.
    const libOf = new Map<string, { libraryId: string; drive: boolean }>();
    for (let i = 0; i < purge.length; i += 400) {
      for (const r of db
        .select({
          id: episodes.id,
          libraryId: items.libraryId,
          storageType: libraries.storageType,
        })
        .from(episodes)
        .innerJoin(items, eq(items.id, episodes.podcastItemId))
        .innerJoin(libraries, eq(libraries.id, items.libraryId))
        .where(inArray(episodes.id, purge.slice(i, i + 400)))
        .all()) {
        libOf.set(r.id, { libraryId: r.libraryId, drive: r.storageType === "gdrive" });
      }
    }
    const inDrive = (id: string) => libOf.get(id)?.drive === true;
    const bucketPending = purge.filter((id) => !inDrive(id)).length;
    if (env.store.readOnly && bucketPending > 0) {
      env.logger.warn(
        { pending: bucketPending },
        "podcast retention sweep skipped: the media bucket is read-only",
      );
      env.metrics.podcastPreserve.inc({ outcome: "read_only" });
    }
    // Paused Drive libraries (disconnected, read-only) are left for a later sweep.
    const paused = new Set<string>();
    for (const id of purge) {
      const l = libOf.get(id);
      if (l?.drive && !paused.has(l.libraryId)) {
        if (podcastStoreFor(env, l.libraryId, "gdrive").readOnly) paused.add(l.libraryId);
      }
    }
    const todo = purge.filter((id) => {
      const l = libOf.get(id);
      if (l?.drive) return !paused.has(l.libraryId);
      return !env.store.readOnly;
    });
    if (paused.size > 0) {
      env.logger.info(
        { pending: purge.length - todo.length - (env.store.readOnly ? bucketPending : 0) },
        "podcast retention paused for Google Drive libraries that cannot be written now",
      );
    }
    let deleted = 0;
    let bucketBroken = false;
    for (const id of todo) {
      const l = libOf.get(id);
      if (l?.drive ? paused.has(l.libraryId) : bucketBroken) continue;
      try {
        if (await purgeCopy(id)) deleted++;
      } catch (e) {
        if (e instanceof ReadOnlyViolationError) {
          bucketBroken = true;
          continue;
        }
        if (e instanceof PodcastStoreUnavailableError && l) {
          paused.add(l.libraryId);
          continue;
        }
        env.logger.error({ err: errText(e) }, "podcast retention delete failed");
      }
    }
    return { deleted };
  }

  return {
    /** Wire the acquirer of non-RSS episodes (YouTube). Unset: every episode downloads its enclosure. */
    setAcquirer(lookup: AcquirerLookup): void {
      acquirerFor = lookup;
    },
    recoverInterrupted,
    finishUploaded,
    backfill,
    queueEpisode,
    retryFailed,
    runWorker,
    kick,
    idle,
    evaluateFeed,
    sweep,
    markMissing,
    purgeCopy,
  };
}

export type Preserve = ReturnType<typeof createPreserve>;
