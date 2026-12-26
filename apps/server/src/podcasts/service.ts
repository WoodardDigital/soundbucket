/**
 * Adding and managing feeds, follows and pins (phase 4 spec 4a.7). Role checks and audit events
 * live in the route layer; this module enforces the read-only bucket rule, validates input and
 * does the work. Feed URLs are secrets: nothing here logs one, puts one in an error message, or
 * writes one to the audit trail (hosts only).
 */

import { randomUUID } from "node:crypto";
import type { PodcastCreate, PodcastPatch, RetentionInput } from "@soundbucket/api";
import { and, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import { immediate } from "../db/client.js";
import {
  episodes,
  files,
  homeHiddenEpisodes,
  items,
  libraries,
  podcastFollows,
  podcasts,
  type RetentionKindValue,
  users,
} from "../db/schema.js";
import { HttpError } from "../http/errors.js";
import { ReadOnlyViolationError } from "../storage/s3.js";
import { storageState } from "../uploads/quota.js";
import type { Youtube } from "../youtube/index.js";
import { listChurnHolds, releaseChurnHold } from "./churn-hold.js";
import {
  errText,
  FeedError,
  feedUrlHash,
  libraryPrefix,
  normaliseFeedUrl,
  type PodcastEnv,
  sourceKeyOf,
} from "./env.js";
import type { AudioCache } from "./extract.js";
import {
  fetchFeed,
  ingestFeed,
  nextPollDelayMs,
  type Poller,
  refreshCover,
  sortTitleOf,
} from "./poller.js";
import type { Preserve } from "./preserve.js";
import { assertSafeKey } from "./retention.js";
import { checkUrl, hostForLog } from "./ssrf.js";
import {
  PodcastStoreUnavailableError,
  PodcastTrashRefusedError,
  podcastStoreFor,
  storageTypeOf,
} from "./store.js";

export const ADD_BUDGET_MS = 15_000;
const REFRESH_MIN_INTERVAL_MS = 60_000;

const READ_ONLY_MESSAGE =
  "This server's bucket is read-only, so episodes can't be kept on it. Streaming works.";

export const bucketReadOnly = () => new HttpError(409, "bucket_read_only", READ_ONLY_MESSAGE);

const DRIVE_READ_ONLY_MESSAGE =
  "Episodes can't be saved into this Google Drive folder right now (the connection is read-only or disconnected). Streaming works.";

/** The Drive counterpart of `bucket_read_only` (DRIVE-PODCASTS-SPEC P2). */
export const driveReadOnly = () => new HttpError(409, "drive_read_only", DRIVE_READ_ONLY_MESSAGE);

export interface ServiceOptions {
  /** Hard budget of the feed fetch inside `POST /api/podcasts`. Default 15 s. */
  addBudgetMs?: number;
}

function validateRetention(
  r: RetentionInput | undefined,
): { kind: RetentionKindValue; value: number | null } | undefined {
  if (!r) return undefined;
  if (r.kind === "all") return { kind: "all", value: null };
  const v = r.value;
  if (v === null || v === undefined || !Number.isInteger(v) || v < 1 || v > 3650) {
    throw new HttpError(400, "invalid_request", "retention.value: must be between 1 and 3650");
  }
  return { kind: r.kind, value: v };
}

export function createPodcastService(
  env: PodcastEnv,
  deps: { poller: Poller; preserve: Preserve; cache: AudioCache; youtube: Youtube },
  opts: ServiceOptions = {},
) {
  const { db } = env;
  const budget = opts.addBudgetMs ?? ADD_BUDGET_MS;
  /** Throws the read-only error of the library's store (bucket or Drive) when it cannot be written. */
  const requireWritable = (libraryId: string) => {
    const t = storageTypeOf(db, libraryId);
    if (podcastStoreFor(env, libraryId, t).readOnly) {
      throw t === "gdrive" ? driveReadOnly() : bucketReadOnly();
    }
  };
  const onDrive = (libraryId: string) => storageTypeOf(db, libraryId) === "gdrive";
  const lastManualRefresh = new Map<string, number>();
  const background = new Set<Promise<unknown>>();
  const track = (p: Promise<unknown>) => {
    const q = p.catch((e) =>
      env.logger.warn({ err: errText(e) }, "podcast background task failed"),
    );
    background.add(q);
    void q.finally(() => background.delete(q));
  };

  /**
   * Saved episodes count against the adder's storage allowance (admins and unattributed feeds are
   * unlimited). Refuses when there is no allowance or no room left; read-only is checked by callers.
   */
  const requireStorageRoom = (userId: string | null) => {
    if (!userId) return;
    const u = db.select().from(users).where(eq(users.id, userId)).get();
    if (!u) return;
    const st = storageState(db, u);
    if (st.block === "no_allowance") {
      throw new HttpError(
        403,
        "no_storage_allowance",
        "You have no storage allowance, so episodes can't be saved. Streaming works.",
      );
    }
    if (st.block === "full") {
      throw new HttpError(
        413,
        "quota_exceeded",
        "Your storage is full, so episodes can't be saved. Streaming works.",
      );
    }
  };

  const requireEnabled = () => {
    if (!env.cfg.enabled) {
      throw new HttpError(503, "podcasts_disabled", "podcasts are disabled on this server");
    }
  };

  const feedErrorToHttp = (e: FeedError): HttpError => {
    switch (e.code) {
      case "feed_url_blocked":
        return new HttpError(422, "feed_url_blocked", "That address isn't allowed.");
      case "feed_too_large":
        return new HttpError(422, "feed_too_large", "That feed is too large.");
      case "not_a_feed":
        return new HttpError(422, "not_a_feed", "That address isn't a podcast feed.");
      case "no_playable_episodes":
        return new HttpError(
          422,
          "no_playable_episodes",
          "That feed has no audio or video episodes.",
        );
      case "feed_url_invalid":
        return new HttpError(422, "feed_url_invalid", "That doesn't look like a feed address.");
      default:
        return new HttpError(422, "feed_unreachable", "Couldn't reach that feed.");
    }
  };

  return {
    requireEnabled,
    /** Resolves when background work (cover fetches) has settled; tests and shutdown. */
    async idle(): Promise<void> {
      while (background.size > 0) await Promise.all([...background]);
    },

    async add(
      actorUserId: string | null,
      input: PodcastCreate,
    ): Promise<{ podcastId: string; host: string }> {
      requireEnabled();
      const lib = db.select().from(libraries).where(eq(libraries.id, input.libraryId)).get();
      if (!lib) throw new HttpError(404, "library_not_found", "library not found");
      if (lib.kind !== "podcast") {
        throw new HttpError(400, "wrong_library_kind", "that library is not a podcast library");
      }
      // A YouTube source is always kept (there is no enclosure to stream), and has its own backfill.
      const isYoutube = input.source !== undefined;
      if (isYoutube) deps.youtube.requireEnabled();
      else if (input.feedUrl === undefined) {
        throw new HttpError(422, "feed_url_invalid", "That doesn't look like a feed address.");
      }
      const mode = isYoutube ? "preserve" : (input.storageMode ?? "stream");
      const retention = validateRetention(input.retention) ?? { kind: "all" as const, value: null };
      const backfill = isYoutube ? 0 : (input.backfill ?? 0);
      if (backfill > env.cfg.backfillMax) {
        throw new HttpError(
          400,
          "invalid_request",
          `backfill: at most ${env.cfg.backfillMax} episodes`,
        );
      }
      if (mode === "preserve") {
        requireWritable(lib.id);
        // Copies in Drive use the owner's Google storage, not this server's allowance.
        if (lib.storageType !== "gdrive") requireStorageRoom(actorUserId);
      }

      if (input.source) {
        return deps.youtube.add(actorUserId, lib, { source: input.source, retention });
      }
      const checked = checkUrl(input.feedUrl as string, { allow: env.cfg.allowHosts });
      if (!checked.ok) {
        if (checked.kind === "invalid") {
          throw new HttpError(422, "feed_url_invalid", "That doesn't look like a feed address.");
        }
        env.metrics.podcastSsrfBlocked.inc({ stage: checked.stage });
        throw new HttpError(422, "feed_url_blocked", "That address isn't allowed.");
      }
      const normalised = normaliseFeedUrl(checked.url.href);
      const sourceKey = sourceKeyOf(normalised);
      const dup = db
        .select({ id: items.id })
        .from(items)
        .where(and(eq(items.libraryId, lib.id), eq(items.sourceKey, sourceKey)))
        .get();
      if (dup) {
        throw new HttpError(409, "already_subscribed", "already added", {}, { podcastId: dup.id });
      }

      let fetched: Awaited<ReturnType<typeof fetchFeed>>;
      try {
        fetched = await fetchFeed(env, normalised, { totalTimeoutMs: budget });
      } catch (e) {
        throw feedErrorToHttp(e instanceof FeedError ? e : new FeedError("feed_unreachable", ""));
      }
      if (fetched.kind !== "ok") throw feedErrorToHttp(new FeedError("feed_unreachable", "status"));
      if (fetched.feed.episodes.length === 0) {
        throw feedErrorToHttp(new FeedError("no_playable_episodes", ""));
      }
      // A permanent redirect on the first hop moves the stored URL (identity stays the original key).
      const storedUrl = fetched.movedTo ? normaliseFeedUrl(fetched.movedTo) : normalised;
      const t = env.now();
      const itemId = randomUUID();
      const feed = fetched.feed;
      try {
        immediate(db, (tx) => {
          tx.insert(items)
            .values({
              id: itemId,
              libraryId: lib.id,
              kind: "podcast",
              sourceKey,
              title: feed.title,
              sortTitle: sortTitleOf(feed.title),
              fingerprint: "",
              addedAt: t,
              updatedAt: t,
            })
            .run();
          tx.insert(podcasts)
            .values({
              itemId,
              feedUrl: storedUrl,
              feedUrlHash: feedUrlHash(storedUrl),
              storageMode: mode,
              retentionKind: retention.kind,
              retentionValue: retention.value,
              keepVideo: input.keepVideo ?? false,
              pollIntervalMinutes: env.cfg.pollMinutes,
              etag: fetched.etag,
              lastModified: fetched.lastModified,
              lastPolledAt: t,
              lastSuccessAt: t,
              nextPollAt: t + nextPollDelayMs(env.cfg.pollMinutes, feed.ttlMinutes, env.random()),
              feedStatus: "ok",
              createdBy: actorUserId,
              addedBy: actorUserId,
              createdAt: t,
            })
            .run();
          ingestFeed(env, tx, {
            itemId,
            libraryId: lib.id,
            feed,
            storageMode: mode,
            queueNew: mode === "preserve",
            initial: true,
          });
          if (actorUserId) {
            tx.insert(podcastFollows)
              .values({ userId: actorUserId, podcastItemId: itemId, createdAt: t })
              .run();
          }
        });
      } catch (e) {
        if (/UNIQUE constraint failed: items\.library_id, items\.source_key/.test(errText(e))) {
          const existing = db
            .select({ id: items.id })
            .from(items)
            .where(and(eq(items.libraryId, lib.id), eq(items.sourceKey, sourceKey)))
            .get();
          throw new HttpError(
            409,
            "already_subscribed",
            "already added",
            {},
            {
              podcastId: existing?.id ?? null,
            },
          );
        }
        throw e;
      }
      env.metrics.podcastNewEpisodes.inc(feed.episodes.length);
      if (feed.unsupported > 0) {
        env.logger.warn(
          { host: hostForLog(storedUrl), skipped: feed.unsupported },
          "podcast feed items skipped: unsupported enclosure type (HLS or unknown)",
        );
      }
      if (feed.coverUrl) track(refreshCover(env, itemId, feed.coverUrl));
      if (mode === "preserve") {
        deps.preserve.backfill(itemId, backfill);
        deps.preserve.kick();
      }
      return { podcastId: itemId, host: hostForLog(storedUrl) };
    },

    patch(itemId: string, input: PodcastPatch): { host: string } {
      requireEnabled();
      const row = db
        .select({
          mode: podcasts.storageMode,
          kind: podcasts.retentionKind,
          value: podcasts.retentionValue,
          feedUrl: podcasts.feedUrl,
          addedBy: podcasts.addedBy,
          libraryId: items.libraryId,
        })
        .from(podcasts)
        .innerJoin(items, eq(items.id, podcasts.itemId))
        .where(eq(podcasts.itemId, itemId))
        .get();
      if (!row) throw new HttpError(404, "not_found", "podcast not found");
      if (deps.youtube.isYoutubeShow(itemId)) {
        if (input.storageMode === "stream") {
          throw new HttpError(
            409,
            "youtube_requires_preserve",
            "YouTube episodes can only be kept, not streamed.",
          );
        }
        if (input.keepVideo !== undefined) {
          throw new HttpError(
            409,
            "youtube_use_options",
            "Change audio only in the YouTube options of this show.",
          );
        }
      }
      const retention = validateRetention(input.retention);
      const mode = input.storageMode ?? row.mode;
      if (input.backfill !== undefined && input.backfill > env.cfg.backfillMax) {
        throw new HttpError(
          400,
          "invalid_request",
          `backfill: at most ${env.cfg.backfillMax} episodes`,
        );
      }
      // Preserve on a read-only bucket changes nothing, not even the other fields of this patch.
      if (mode === "preserve") requireWritable(row.libraryId);
      // Turning preserve on (or asking for a backfill) needs room in the adder's allowance (bucket
      // libraries only: Drive copies use the owner's Google storage).
      if (
        mode === "preserve" &&
        (row.mode !== "preserve" || input.backfill) &&
        !onDrive(row.libraryId)
      ) {
        requireStorageRoom(row.addedBy);
      }
      const set: Partial<typeof podcasts.$inferInsert> = {};
      if (input.storageMode !== undefined) set.storageMode = input.storageMode;
      if (retention) {
        set.retentionKind = retention.kind;
        set.retentionValue = retention.value;
      }
      if (input.keepVideo !== undefined) set.keepVideo = input.keepVideo;
      if (input.pollIntervalMinutes !== undefined) {
        set.pollIntervalMinutes = input.pollIntervalMinutes;
      }
      if (Object.keys(set).length > 0) {
        db.update(podcasts).set(set).where(eq(podcasts.itemId, itemId)).run();
      }
      if (input.storageMode === "stream") {
        // Stream means no preserve writes: queued work for unpinned episodes is dropped (a running
        // one is stopped by the worker's own recheck before it records or keeps anything).
        db.update(episodes)
          .set({ preserveState: "none", preserveNextAt: null, preserveAttempts: 0 })
          .where(
            and(
              eq(episodes.podcastItemId, itemId),
              inArray(episodes.preserveState, ["queued", "failed"]),
              eq(episodes.pinned, false),
              isNull(episodes.fileId),
            ),
          )
          .run();
      }
      if (retention || input.storageMode !== undefined) deps.preserve.evaluateFeed(itemId);
      if (mode === "preserve") {
        if (input.backfill) deps.preserve.backfill(itemId, input.backfill);
        deps.preserve.kick();
      }
      return { host: hostForLog(row.feedUrl) };
    },

    /**
     * Remove a show. Preserved objects stay in the bucket unless `deletePreserved`; each deletion
     * uses the key recorded in this app's own `files` row, inside the library prefix.
     */
    async remove(itemId: string, deletePreserved: boolean): Promise<{ kept: number }> {
      const item = db
        .select({ libraryId: items.libraryId })
        .from(items)
        .where(eq(items.id, itemId))
        .get();
      if (!item) return { kept: 0 };
      const copies = db
        .select({
          episodeId: episodes.id,
          fileId: files.id,
          key: files.key,
          fileLib: files.libraryId,
        })
        .from(episodes)
        .innerJoin(files, eq(files.id, episodes.fileId))
        .where(eq(episodes.podcastItemId, itemId))
        .all();
      if (deletePreserved && copies.length > 0) {
        const drive = onDrive(item.libraryId);
        // Drive: copies go to the owner's Drive bin, and only this library's own (P3).
        const store = podcastStoreFor(env, item.libraryId, drive ? "gdrive" : "s3");
        if (drive) requireWritable(item.libraryId);
        else if (env.store.readOnly) throw bucketReadOnly();
        const prefix = libraryPrefix(db, item.libraryId) ?? "";
        for (const c of copies) {
          try {
            if (c.fileLib !== item.libraryId) throw new Error("foreign file");
            assertSafeKey(c.key, prefix);
            try {
              await store.delete(c.key);
            } catch (e) {
              // Not this library's copy any more: left in Drive untouched, the record goes.
              if (!(e instanceof PodcastTrashRefusedError)) throw e;
            }
          } catch (e) {
            if (e instanceof ReadOnlyViolationError) throw bucketReadOnly();
            if (e instanceof PodcastStoreUnavailableError) throw driveReadOnly();
            env.logger.error(
              { err: errText(e) },
              "podcast removal: deleting a preserved copy failed",
            );
            throw new HttpError(
              502,
              "delete_failed",
              "could not delete a preserved copy; nothing else was changed",
            );
          }
          // Recorded as gone at once, so an aborted removal leaves no dangling reference.
          immediate(db, (tx) => {
            tx.update(episodes)
              .set({ fileId: null, preserveState: "none", retentionExpiredAt: null })
              .where(eq(episodes.id, c.episodeId))
              .run();
            tx.delete(files).where(eq(files.id, c.fileId)).run();
          });
        }
      }
      const episodeIds = db
        .select({ id: episodes.id })
        .from(episodes)
        .where(eq(episodes.podcastItemId, itemId))
        .all()
        .map((r) => r.id);
      const remaining = db
        .select({ fileId: episodes.fileId })
        .from(episodes)
        .where(and(eq(episodes.podcastItemId, itemId), isNotNull(episodes.fileId)))
        .all()
        .map((r) => r.fileId as string);
      immediate(db, (tx) => {
        // FTS rows (episode ids in chunks), then the item (cascades episodes, follows, the show row).
        tx.run(
          sql`DELETE FROM podcast_search WHERE entity_type = 'podcast' AND entity_id = ${itemId}`,
        );
        for (let i = 0; i < episodeIds.length; i += 400) {
          const chunk = episodeIds.slice(i, i + 400);
          tx.run(
            sql`DELETE FROM podcast_search WHERE entity_type = 'episode' AND entity_id IN (${sql.join(
              chunk.map((x) => sql`${x}`),
              sql`, `,
            )})`,
          );
        }
        tx.delete(items).where(eq(items.id, itemId)).run();
        // Their objects are kept; the rows that referred to them go.
        if (remaining.length > 0) tx.delete(files).where(inArray(files.id, remaining)).run();
      });
      for (const id of episodeIds) track(deps.cache.removeEpisode(id));
      lastManualRefresh.delete(itemId);
      return { kept: deletePreserved ? 0 : remaining.length };
    },

    follow(userId: string, itemId: string): void {
      db.insert(podcastFollows)
        .values({ userId, podcastItemId: itemId, createdAt: env.now() })
        .onConflictDoNothing()
        .run();
    },

    /** Hide episodes from the caller's Home (ids are already scope-checked); re-hiding refreshes the time. */
    hideFromHome(userId: string, episodeIds: string[]): void {
      const hiddenAt = env.now();
      immediate(db, (tx) => {
        for (const episodeId of episodeIds) {
          tx.insert(homeHiddenEpisodes)
            .values({ userId, episodeId, hiddenAt })
            .onConflictDoUpdate({
              target: [homeHiddenEpisodes.userId, homeHiddenEpisodes.episodeId],
              set: { hiddenAt },
            })
            .run();
        }
      });
    },

    unhideFromHome(userId: string, episodeId: string): void {
      db.delete(homeHiddenEpisodes)
        .where(
          and(eq(homeHiddenEpisodes.userId, userId), eq(homeHiddenEpisodes.episodeId, episodeId)),
        )
        .run();
    },

    unfollow(userId: string, itemId: string): void {
      db.delete(podcastFollows)
        .where(and(eq(podcastFollows.userId, userId), eq(podcastFollows.podcastItemId, itemId)))
        .run();
    },

    /** Queue one poll at once (coalesced with a running one); one manual refresh per feed per 60 s. */
    refresh(itemId: string, opts: { retryFailed?: boolean } = {}): void {
      requireEnabled();
      const t = env.now();
      const last = lastManualRefresh.get(itemId);
      if (last !== undefined && t - last < REFRESH_MIN_INTERVAL_MS) {
        const wait = Math.ceil((REFRESH_MIN_INTERVAL_MS - (t - last)) / 1000);
        throw new HttpError(429, "rate_limited", "refreshed too recently; try again shortly", {
          "retry-after": String(wait),
        });
      }
      lastManualRefresh.set(itemId, t);
      if (opts.retryFailed !== false) deps.preserve.retryFailed(itemId);
      // A YouTube show is listed through its backend, never through the feed poller.
      if (deps.youtube.isYoutubeShow(itemId)) track(deps.youtube.listSource(itemId));
      else track(deps.poller.poll(itemId));
    },

    /** Pin or unpin an episode (any feed mode). Pinning on a read-only bucket changes nothing. */
    setPinned(
      episodeId: string,
      pinned: boolean,
    ): { host: string; podcastId: string; libraryId: string } {
      requireEnabled();
      const row = db
        .select({
          fileId: episodes.fileId,
          podcastId: episodes.podcastItemId,
          mode: podcasts.storageMode,
          feedUrl: podcasts.feedUrl,
          libraryId: items.libraryId,
        })
        .from(episodes)
        .innerJoin(podcasts, eq(podcasts.itemId, episodes.podcastItemId))
        .innerJoin(items, eq(items.id, episodes.podcastItemId))
        .where(eq(episodes.id, episodeId))
        .get();
      if (!row) throw new HttpError(404, "not_found", "episode not found");
      const out = {
        host: hostForLog(row.feedUrl),
        podcastId: row.podcastId,
        libraryId: row.libraryId,
      };
      if (pinned) {
        requireWritable(row.libraryId);
        db.update(episodes)
          .set({ pinned: true, retentionExpiredAt: null })
          .where(eq(episodes.id, episodeId))
          .run();
        if (row.fileId === null) deps.preserve.queueEpisode(episodeId);
        deps.preserve.kick();
        return out;
      }
      db.update(episodes).set({ pinned: false }).where(eq(episodes.id, episodeId)).run();
      if (row.fileId !== null) {
        if (row.mode === "stream") {
          // The copy existed only because of the pin: expire it now (the grace delay applies).
          db.update(episodes)
            .set({ retentionExpiredAt: env.now() })
            .where(eq(episodes.id, episodeId))
            .run();
        } else deps.preserve.evaluateFeed(row.podcastId);
      } else if (row.mode === "stream") {
        // Not copied yet: drop the pending work.
        db.update(episodes)
          .set({ preserveState: "none", preserveNextAt: null })
          .where(
            and(eq(episodes.id, episodeId), inArray(episodes.preserveState, ["queued", "failed"])),
          )
          .run();
      }
      return out;
    },

    /** Queue the episodes held back by a GUID-churn refresh for preserve (newest first). */
    releaseHeld(itemId: string, limit?: number): number {
      requireEnabled();
      const lib = db
        .select({ libraryId: items.libraryId })
        .from(items)
        .where(eq(items.id, itemId))
        .get();
      if (lib) requireWritable(lib.libraryId);
      else if (env.store.readOnly) throw bucketReadOnly();
      return releaseChurnHold(db, itemId, env.now(), limit);
    },

    heldEpisodes(itemId: string): number {
      return listChurnHolds(db, itemId).reduce((n, h) => n + h.count, 0);
    },

    /** Mark every preserved copy of the feed expired now (grace applies). */
    clearPreserved(itemId: string, includePinned: boolean): number {
      requireEnabled();
      const lib = db
        .select({ libraryId: items.libraryId })
        .from(items)
        .where(eq(items.id, itemId))
        .get();
      if (lib) requireWritable(lib.libraryId);
      else if (env.store.readOnly) throw bucketReadOnly();
      const t = env.now();
      const res = db
        .update(episodes)
        .set({
          retentionExpiredAt: sql`coalesce(${episodes.retentionExpiredAt}, ${t})`,
          // Pinned copies are only expired when asked for, and then they are unpinned too.
          ...(includePinned ? { pinned: false } : {}),
        })
        .where(
          and(
            eq(episodes.podcastItemId, itemId),
            isNotNull(episodes.fileId),
            includePinned ? undefined : eq(episodes.pinned, false),
          ),
        )
        .run();
      return res.changes;
    },
  };
}

export type PodcastService = ReturnType<typeof createPodcastService>;
