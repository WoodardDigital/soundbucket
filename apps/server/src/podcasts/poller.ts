/**
 * Feed fetching, ingest and polling (phase 4 spec 4a.6). State lives in the database
 * (`next_poll_at`, failure counters), so a restart loses nothing. Every request goes through
 * `safeFetch`; with no feed due a pass makes no request at all.
 */

import { randomUUID } from "node:crypto";
import { and, asc, eq, isNotNull, lte, ne, sql } from "drizzle-orm";
import { type Db, immediate, type Tx } from "../db/client.js";
import { art, episodes, items, podcasts, youtubeSources } from "../db/schema.js";
import { buildCover, isImageBytes } from "../scan/covers.js";
import { recordChurnHold } from "./churn-hold.js";
import {
  DAY_MS,
  errText,
  FeedError,
  feedUrlHash,
  MB,
  normaliseFeedUrl,
  type PodcastEnv,
  sortTitleOf,
} from "./env.js";
import { FeedParseError, type ParsedFeed, parseFeed } from "./feed.js";
import { FetchError, readAll } from "./safe-fetch.js";
import { hostForLog, redactUrlText, userAgentFor } from "./ssrf.js";

// ---------------------------------------------------------------------------------------------
// Pure scheduling arithmetic
// ---------------------------------------------------------------------------------------------

/** `now + max(interval, ttl)` with ±10% jitter. `random` is 0..1. */
export function nextPollDelayMs(
  intervalMinutes: number,
  ttlMinutes: number | null,
  random: number,
): number {
  const base = Math.max(intervalMinutes, ttlMinutes ?? 0) * 60_000;
  return Math.round(base * (0.9 + random * 0.2));
}

/** Failed poll: `min(interval × 2^failures, 24 h)` (failures counted before this one). */
export function backoffMs(intervalMinutes: number, failures: number): number {
  return Math.min(intervalMinutes * 60_000 * 2 ** failures, DAY_MS);
}

/** `error` status from the third consecutive failure. */
export const failureStatus = (failures: number): "ok" | "error" => (failures >= 3 ? "error" : "ok");

// ---------------------------------------------------------------------------------------------
// Fetching one feed
// ---------------------------------------------------------------------------------------------

export type FeedFetch =
  | {
      kind: "ok";
      feed: ParsedFeed;
      etag: string | null;
      lastModified: string | null;
      movedTo: string | null;
    }
  | { kind: "not_modified"; movedTo: string | null }
  | { kind: "gone" };

export function toFeedError(e: unknown, host: string): FeedError {
  if (e instanceof FeedError) return e;
  if (e instanceof FeedParseError) {
    return new FeedError(e.code === "feed_too_large" ? "feed_too_large" : "not_a_feed", host);
  }
  if (e instanceof FetchError) {
    if (e.code === "blocked_url" || e.code === "blocked_address") {
      return new FeedError("feed_url_blocked", host, true);
    }
    if (e.code === "too_large") return new FeedError("feed_too_large", host);
    return new FeedError(
      "feed_unreachable",
      e.status !== undefined ? `${e.code} ${e.status} (${host})` : `${e.code} (${host})`,
    );
  }
  return new FeedError("feed_unreachable", `unexpected failure (${host})`);
}

/** Decode with the encoding declared in the XML prolog when the runtime knows it (default UTF-8). */
export function decodeFeedBytes(buf: Buffer): string {
  const head = buf.subarray(0, 200).toString("latin1");
  const label = /<\?xml[^>]*encoding\s*=\s*["']([A-Za-z0-9_.:-]+)["']/i.exec(head)?.[1];
  if (label && !/^utf-?8$/i.test(label)) {
    try {
      return new TextDecoder(label).decode(buf);
    } catch {
      // unknown label: UTF-8
    }
  }
  return buf.toString("utf8");
}

export async function fetchFeed(
  env: PodcastEnv,
  url: string,
  opts: {
    etag?: string | null;
    lastModified?: string | null;
    totalTimeoutMs?: number;
    signal?: AbortSignal;
  } = {},
): Promise<FeedFetch> {
  const host = hostForLog(url);
  const headers: Record<string, string> = {
    accept: "application/rss+xml, application/xml;q=0.9, text/xml;q=0.8, */*;q=0.5",
  };
  if (opts.etag) headers["if-none-match"] = opts.etag;
  if (opts.lastModified) headers["if-modified-since"] = opts.lastModified;
  try {
    const res = await env.fetch({
      url,
      purpose: "poll",
      maxBytes: env.cfg.maxFeedMb * MB,
      totalTimeoutMs: opts.totalTimeoutMs ?? 30_000,
      headers,
      signal: opts.signal,
    });
    const movedTo = res.firstHop?.url ?? null;
    if (res.status === 304) {
      res.destroy();
      return { kind: "not_modified", movedTo };
    }
    if (res.status === 410) {
      res.destroy();
      return { kind: "gone" };
    }
    if (res.status < 200 || res.status >= 300) {
      res.destroy();
      throw new FetchError("bad_status", host, res.status);
    }
    const text = decodeFeedBytes(await readAll(res));
    const feed = parseFeed(text, {
      maxBytes: env.cfg.maxFeedMb * MB,
      maxEpisodes: env.cfg.maxEpisodesPerFeed,
      maxElements: env.cfg.maxFeedElements,
      now: env.now(),
    });
    const elements = feed.elementCount ?? 0;
    const parseMs = feed.parseMs ?? 0;
    env.metrics.podcastFeedElements.observe(elements);
    env.metrics.podcastFeedParseSeconds.observe(parseMs / 1000);
    // Large feeds stall the event loop while they parse: say so, so the cap can be tuned.
    env.logger[elements >= 20_000 ? "info" : "debug"](
      { host, elements, parseMs: Math.round(parseMs) },
      "podcast feed parsed",
    );
    return {
      kind: "ok",
      feed,
      etag: headerValue(res.headers.etag),
      lastModified: headerValue(res.headers["last-modified"]),
      movedTo,
    };
  } catch (e) {
    throw toFeedError(e, host);
  }
}

const headerValue = (v: string | string[] | undefined): string | null => {
  const s = Array.isArray(v) ? v[0] : v;
  return s ? s.slice(0, 500) : null;
};

// ---------------------------------------------------------------------------------------------
// Ingest
// ---------------------------------------------------------------------------------------------

export { sortTitleOf };

const ftsInsert = (
  tx: Tx,
  row: {
    type: "podcast" | "episode";
    id: string;
    library: string;
    title: string;
    show: string;
    author: string;
  },
) =>
  tx.run(
    sql`INSERT INTO podcast_search (entity_type, entity_id, library_id, title, show, author) VALUES (${row.type}, ${row.id}, ${row.library}, ${row.title}, ${row.show}, ${row.author})`,
  );

/** When each show's search row was last written or checked (per process). */
const ftsCheckedAt = new Map<string, number>();
const FTS_CHECK_EVERY_MS = 24 * 3_600_000;

export interface IngestArgs {
  itemId: string;
  libraryId: string;
  feed: ParsedFeed;
  storageMode: "stream" | "preserve";
  /** Queue new episodes for preserve (set for preserve feeds; backfill is handled by the caller). */
  queueNew: boolean;
  /** Initial import: do not queue anything (the caller backfills explicitly). */
  initial?: boolean;
}

/** A refresh adding more than this many new episodes, and more than half of what the feed had, is churn. */
const CHURN_MIN_NEW = 25;

/**
 * GUIDs of the new episodes to queue for preserve. Only episodes the retention setting would keep
 * are queued (a `last_n=10` feed does not download hundreds of copies it would delete days later).
 * When most of a feed's episodes are new at once (a host that rewrote its GUIDs), nothing is
 * queued: the rows are added, the downloads are held, and the event is logged and counted.
 */
function chooseQueued(
  env: PodcastEnv,
  tx: Tx,
  a: IngestArgs,
  existing: Map<string, { id: string; pubDate: number }>,
  now: number,
): Set<string> {
  const out = new Set<string>();
  if (!a.queueNew || a.initial) return out;
  const fresh = a.feed.episodes.filter((p) => !existing.has(p.guid));
  if (fresh.length === 0) return out;
  if (existing.size > 0 && fresh.length > Math.max(CHURN_MIN_NEW, existing.size / 2)) {
    env.metrics.podcastGuidChurn.inc();
    recordChurnHold(tx, { podcastItemId: a.itemId, firstSeenAt: now, count: fresh.length });
    env.logger.warn(
      { itemId: a.itemId, existing: existing.size, added: fresh.length },
      "podcast feed replaced most of its episodes at once; preserve downloads held until an admin queues them",
    );
    return out;
  }
  const pod = tx
    .select({ kind: podcasts.retentionKind, value: podcasts.retentionValue })
    .from(podcasts)
    .where(eq(podcasts.itemId, a.itemId))
    .get();
  if (!pod || pod.value === null || pod.kind === "all") {
    for (const p of fresh) out.add(p.guid);
    return out;
  }
  if (pod.kind === "days") {
    const cutoff = now - pod.value * DAY_MS;
    for (const p of fresh) if ((p.pubDate ?? now) >= cutoff) out.add(p.guid);
    return out;
  }
  // last_n: rank every episode (old and new) the way retention does, newest first.
  const ranked = [
    ...[...existing.values()].map((e) => ({
      key: null as string | null,
      id: e.id,
      pub: e.pubDate,
    })),
    ...fresh.map((p) => ({ key: p.guid as string | null, id: p.guid, pub: p.pubDate ?? now })),
  ].sort((x, y) => y.pub - x.pub || (x.id < y.id ? -1 : 1));
  for (const [i, r] of ranked.entries()) {
    if (i < pod.value && r.key !== null) out.add(r.key);
  }
  return out;
}

/**
 * Upsert the show and its episodes by `(podcast_item_id, guid)` inside the caller's transaction.
 * Episodes absent from the feed are kept. Returns the ids of new episodes.
 */
export function ingestFeed(env: PodcastEnv, tx: Tx, a: IngestArgs): { newIds: string[] } {
  const now = env.now();
  const { feed } = a;
  const existingItem = tx
    .select({ title: items.title })
    .from(items)
    .where(eq(items.id, a.itemId))
    .get();
  const titleChanged = existingItem !== undefined && existingItem.title !== feed.title;
  const oldAuthor = tx
    .select({ author: podcasts.author })
    .from(podcasts)
    .where(eq(podcasts.itemId, a.itemId))
    .get()?.author;
  // The show's search row holds title and author: rewrite it only when one of them changed (or
  // on the first ingest). Every rewrite reads the whole FTS table, and most polls change nothing.
  let showChanged =
    a.initial === true ||
    existingItem === undefined ||
    titleChanged ||
    (oldAuthor ?? "") !== (feed.author ?? "");
  // Self-repair: the FTS table has no indexed path to a row, so checking that the show row exists
  // reads the whole table. Do it once per show per day (and on the first poll after a start), not on every poll.
  if (showChanged) {
    ftsCheckedAt.set(a.itemId, now);
  } else if (now - (ftsCheckedAt.get(a.itemId) ?? 0) >= FTS_CHECK_EVERY_MS) {
    ftsCheckedAt.set(a.itemId, now);
    const row = tx.get(
      sql`SELECT 1 AS x FROM podcast_search WHERE entity_type = 'podcast' AND entity_id = ${a.itemId} LIMIT 1`,
    );
    if (!row) showChanged = true;
  }
  tx.update(items)
    .set({ title: feed.title, sortTitle: sortTitleOf(feed.title), updatedAt: now })
    .where(eq(items.id, a.itemId))
    .run();
  tx.update(podcasts)
    .set({
      author: feed.author,
      description: feed.description,
      language: feed.language,
      siteUrl: feed.siteUrl,
      explicit: feed.explicit,
    })
    .where(eq(podcasts.itemId, a.itemId))
    .run();

  const existing = new Map(
    tx
      .select()
      .from(episodes)
      .where(eq(episodes.podcastItemId, a.itemId))
      .all()
      .map((e) => [e.guid, e]),
  );
  const author = feed.author ?? "";
  const newIds: string[] = [];
  const retitled: string[] = [];
  const queueSet = chooseQueued(env, tx, a, existing, now);
  for (const p of feed.episodes) {
    const e = existing.get(p.guid);
    if (!e) {
      const id = randomUUID();
      newIds.push(id);
      const queue = queueSet.has(p.guid);
      tx.insert(episodes)
        .values({
          id,
          podcastItemId: a.itemId,
          guid: p.guid,
          title: p.title,
          description: p.description,
          pubDate: p.pubDate ?? now,
          season: p.season,
          number: p.number,
          episodeType: p.episodeType,
          explicit: p.explicit,
          enclosureUrl: p.enclosureUrl,
          enclosureType: p.enclosureType,
          enclosureSize: p.enclosureSize,
          mediaKind: p.mediaKind,
          durationMs: p.durationMs,
          preserveState: queue ? "queued" : "none",
          preserveNextAt: queue ? now : null,
          firstSeenAt: now,
          updatedAt: now,
        })
        .run();
      ftsInsert(tx, {
        type: "episode",
        id,
        library: a.libraryId,
        title: p.title,
        show: feed.title,
        author,
      });
      continue;
    }
    // A preserved copy's probed duration beats the feed's claim; a changed enclosure URL never
    // drops the preserved copy.
    const durationMs = e.fileId ? e.durationMs : (p.durationMs ?? e.durationMs);
    const changed =
      e.title !== p.title ||
      e.description !== p.description ||
      e.enclosureUrl !== p.enclosureUrl ||
      e.enclosureType !== p.enclosureType ||
      e.enclosureSize !== p.enclosureSize ||
      e.mediaKind !== p.mediaKind ||
      e.durationMs !== durationMs ||
      e.season !== p.season ||
      e.number !== p.number ||
      e.episodeType !== p.episodeType ||
      e.explicit !== p.explicit ||
      (p.pubDate !== null && e.pubDate !== p.pubDate);
    if (!changed) continue;
    if (e.title !== p.title) retitled.push(e.id);
    tx.update(episodes)
      .set({
        title: p.title,
        description: p.description,
        enclosureUrl: p.enclosureUrl,
        enclosureType: p.enclosureType,
        enclosureSize: p.enclosureSize,
        mediaKind: p.mediaKind,
        durationMs,
        season: p.season,
        number: p.number,
        episodeType: p.episodeType,
        explicit: p.explicit,
        pubDate: p.pubDate ?? e.pubDate,
        updatedAt: now,
      })
      .where(eq(episodes.id, e.id))
      .run();
  }

  // Search rows: the show row when its title or author changed, changed episode titles, and every
  // episode when the show was renamed (the `show` column is searchable). New episodes were
  // inserted above and have nothing to delete.
  const redo = titleChanged
    ? [...existing.values()].map((e) => ({
        id: e.id,
        title: feed.episodes.find((p) => p.guid === e.guid)?.title ?? e.title,
      }))
    : retitled.map((id) => {
        const row = [...existing.values()].find((e) => e.id === id);
        const p = feed.episodes.find((x) => x.guid === row?.guid);
        return { id, title: p?.title ?? row?.title ?? "" };
      });
  // One DELETE for the show row and the episode rows: the FTS table cannot look up its UNINDEXED
  // columns, so every DELETE reads the whole table. Ids are UUIDs, unique across entity types.
  // A rowid delete would be free, but rows have no indexed path to their rowid without a schema change.
  const staleIds = [...(showChanged ? [a.itemId] : []), ...redo.map((c) => c.id)];
  for (let i = 0; i < staleIds.length; i += 400) {
    tx.run(
      sql`DELETE FROM podcast_search WHERE entity_type IN ('podcast', 'episode') AND entity_id IN (${sql.join(
        staleIds.slice(i, i + 400).map((id) => sql`${id}`),
        sql`, `,
      )})`,
    );
  }
  if (showChanged) {
    ftsInsert(tx, {
      type: "podcast",
      id: a.itemId,
      library: a.libraryId,
      title: feed.title,
      show: feed.title,
      author,
    });
  }
  for (let i = 0; i < redo.length; i += 400) {
    const chunk = redo.slice(i, i + 400);
    for (const c of chunk) {
      ftsInsert(tx, {
        type: "episode",
        id: c.id,
        library: a.libraryId,
        title: c.title,
        show: feed.title,
        author,
      });
    }
  }
  return { newIds };
}

// ---------------------------------------------------------------------------------------------
// Cover
// ---------------------------------------------------------------------------------------------

const COVER_MAX_BYTES = 10 * MB;

/** Fetch the show's cover through `safeFetch`; a failure is a warning, never a poll failure. */
export async function refreshCover(
  env: PodcastEnv,
  itemId: string,
  coverUrl: string,
): Promise<boolean> {
  // Every false return logs one warning with the reason. Never the URL: only its host.
  const host = hostForLog(coverUrl);
  const fail = (reason: string, extra: Record<string, unknown> = {}): false => {
    env.logger.warn({ host, reason, ...extra }, "podcast cover fetch failed");
    return false;
  };
  try {
    const res = await env.fetch({
      url: coverUrl,
      purpose: "cover",
      maxBytes: COVER_MAX_BYTES,
      totalTimeoutMs: 30_000,
      headers: { accept: "image/jpeg, image/png, image/webp" },
    });
    if (res.status !== 200) {
      res.destroy();
      return fail("upstream_status", { status: res.status });
    }
    const contentType = headerValue(res.headers["content-type"]);
    const bytes = await readAll(res);
    if (!isImageBytes(bytes)) {
      return fail("not_an_image", { bytes: bytes.length, contentType });
    }
    const ext = bytes[0] === 0xff ? ".jpg" : bytes[0] === 0x89 ? ".png" : ".webp";
    const problems: string[] = [];
    const cover = await buildCover(
      {
        ffmpegPath: env.tools.ffmpegPath,
        timeoutMs: env.tools.timeoutMs,
        artDir: env.dirs.art,
        userAgent: userAgentFor(env.version),
      },
      { kind: "bytes", bytes, extension: ext, source: "feed" },
      (message) => problems.push(message),
    );
    if (!cover) {
      return fail("transcode_failed", { detail: problems.join("; ") || undefined, contentType });
    }
    const linked = immediate(env.db, (tx) => {
      tx.insert(art)
        .values({
          id: randomUUID(),
          hash: cover.hash,
          source: "feed",
          width: cover.width,
          height: cover.height,
          createdAt: env.now(),
        })
        .onConflictDoNothing()
        .run();
      const a = tx.select({ id: art.id }).from(art).where(eq(art.hash, cover.hash)).get();
      if (!a) return false;
      tx.update(items).set({ coverArtId: a.id }).where(eq(items.id, itemId)).run();
      tx.update(podcasts).set({ coverUrl }).where(eq(podcasts.itemId, itemId)).run();
      return true;
    });
    return linked ? true : fail("art_row_missing");
  } catch (e) {
    return fail("error", { err: redactUrlText(errText(e)) });
  }
}

// ---------------------------------------------------------------------------------------------
// The poller
// ---------------------------------------------------------------------------------------------

export interface PollHooks {
  /** After a successful poll: queue preserve work and evaluate retention. */
  afterPoll(itemId: string, newEpisodes: number): void;
}

export type PollResult = "ok" | "not_modified" | "error" | "blocked" | "gone" | "skipped";

export function createPoller(env: PodcastEnv, hooks: PollHooks) {
  const { db } = env;
  const inflight = new Map<string, Promise<PollResult>>();
  let passRunning = false;

  async function pollNow(itemId: string): Promise<PollResult> {
    const row = db
      .select({
        feedUrl: podcasts.feedUrl,
        etag: podcasts.etag,
        lastModified: podcasts.lastModified,
        interval: podcasts.pollIntervalMinutes,
        failures: podcasts.consecutiveFailures,
        mode: podcasts.storageMode,
        coverUrl: podcasts.coverUrl,
        libraryId: items.libraryId,
        coverArtId: items.coverArtId,
      })
      .from(podcasts)
      .innerJoin(items, eq(items.id, podcasts.itemId))
      .where(eq(podcasts.itemId, itemId))
      .get();
    if (!row) return "skipped";
    // A YouTube show is listed through its backend (`youtube/`), never as a feed.
    if (
      db
        .select({ id: youtubeSources.itemId })
        .from(youtubeSources)
        .where(eq(youtubeSources.itemId, itemId))
        .get()
    ) {
      return "skipped";
    }
    const t0 = performance.now();
    const t = env.now();
    let result: PollResult;
    try {
      const fetched = await fetchFeed(env, row.feedUrl, {
        etag: row.etag,
        lastModified: row.lastModified,
      });
      if (fetched.kind === "gone") {
        db.update(podcasts)
          .set({
            feedStatus: "gone",
            nextPollAt: null,
            lastPolledAt: t,
            lastError: "gone: HTTP 410",
          })
          .where(eq(podcasts.itemId, itemId))
          .run();
        result = "gone";
      } else {
        const moved =
          fetched.movedTo && normaliseFeedUrl(fetched.movedTo) !== normaliseFeedUrl(row.feedUrl)
            ? normaliseFeedUrl(fetched.movedTo)
            : null;
        const ttl = fetched.kind === "ok" ? fetched.feed.ttlMinutes : null;
        const ok = {
          feedStatus: "ok" as const,
          consecutiveFailures: 0,
          lastError: null,
          lastPolledAt: t,
          lastSuccessAt: t,
          nextPollAt: t + nextPollDelayMs(row.interval, ttl, env.random()),
          ...(moved ? { feedUrl: moved, feedUrlHash: feedUrlHash(moved) } : {}),
        };
        if (fetched.kind === "not_modified") {
          db.update(podcasts).set(ok).where(eq(podcasts.itemId, itemId)).run();
          result = "not_modified";
        } else {
          const { newIds } = immediate(db, (tx) => {
            const r = ingestFeed(env, tx, {
              itemId,
              libraryId: row.libraryId,
              feed: fetched.feed,
              storageMode: row.mode,
              queueNew: row.mode === "preserve",
            });
            tx.update(podcasts)
              .set({ ...ok, etag: fetched.etag, lastModified: fetched.lastModified })
              .where(eq(podcasts.itemId, itemId))
              .run();
            return r;
          });
          if (newIds.length > 0) env.metrics.podcastNewEpisodes.inc(newIds.length);
          if (fetched.feed.unsupported > 0) {
            env.logger.warn(
              { host: hostForLog(row.feedUrl), skipped: fetched.feed.unsupported },
              "podcast feed items skipped: unsupported enclosure type (HLS or unknown)",
            );
          }
          const cover = fetched.feed.coverUrl;
          if (cover && (cover !== row.coverUrl || !row.coverArtId)) {
            await refreshCover(env, itemId, cover);
          }
          try {
            hooks.afterPoll(itemId, newIds.length);
          } catch (e) {
            env.logger.error({ err: errText(e) }, "podcast post-poll step failed");
          }
          result = "ok";
        }
      }
    } catch (e) {
      const fe = e instanceof FeedError ? e : toFeedError(e, hostForLog(row.feedUrl));
      const failures = row.failures + 1;
      db.update(podcasts)
        .set({
          consecutiveFailures: failures,
          lastError: redactUrlText(`${fe.code}: ${fe.detail}`).slice(0, 200),
          feedStatus: failures >= 3 ? "error" : undefined,
          lastPolledAt: t,
          nextPollAt: t + backoffMs(row.interval, row.failures),
        })
        .where(eq(podcasts.itemId, itemId))
        .run();
      result = fe.blocked ? "blocked" : "error";
      env.logger.warn(
        { host: hostForLog(row.feedUrl), code: fe.code, failures },
        "podcast poll failed",
      );
    }
    env.metrics.podcastPolls.inc({ outcome: result });
    env.metrics.podcastPollDuration.observe((performance.now() - t0) / 1000);
    return result;
  }

  /** Coalesces concurrent polls of the same feed. */
  function poll(itemId: string): Promise<PollResult> {
    const running = inflight.get(itemId);
    if (running) return running;
    const p = pollNow(itemId).finally(() => inflight.delete(itemId));
    inflight.set(itemId, p);
    return p;
  }

  /** Feeds due now, oldest first. A pass over none makes no request. */
  function due(limit: number): { itemId: string; host: string }[] {
    return db
      .select({ itemId: podcasts.itemId, feedUrl: podcasts.feedUrl })
      .from(podcasts)
      .where(
        and(
          isNotNull(podcasts.nextPollAt),
          lte(podcasts.nextPollAt, env.now()),
          ne(podcasts.feedStatus, "gone"),
        ),
      )
      .orderBy(asc(podcasts.nextPollAt))
      .limit(limit)
      .all()
      .map((r) => ({ itemId: r.itemId, host: hostForLog(r.feedUrl) }));
  }

  async function runPass(): Promise<number> {
    if (!env.cfg.enabled || passRunning) return 0;
    passRunning = true;
    try {
      const feeds = due(env.cfg.pollBatch);
      if (feeds.length === 0) return 0;
      // One request per host at a time: a host's feeds run in sequence, hosts in parallel.
      const byHost = new Map<string, string[]>();
      for (const f of feeds) byHost.set(f.host, [...(byHost.get(f.host) ?? []), f.itemId]);
      const queues = [...byHost.values()];
      let next = 0;
      const worker = async () => {
        for (;;) {
          const q = queues[next++];
          if (!q) return;
          for (const id of q) {
            try {
              await poll(id);
            } catch (e) {
              env.logger.error({ err: errText(e) }, "podcast poll crashed");
            }
          }
        }
      };
      await Promise.all(Array.from({ length: env.cfg.pollConcurrency }, worker));
      return feeds.length;
    } finally {
      passRunning = false;
    }
  }

  return { poll, runPass, due };
}

export type Poller = ReturnType<typeof createPoller>;
export type { Db };
