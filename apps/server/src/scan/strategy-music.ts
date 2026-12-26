/**
 * Music scan (`PHASE3-SPEC.md` 3a.4): group folders, fingerprint, album and file re-link, probe,
 * merge tags, write one album per transaction, covers, missing/purge. Read-only on the bucket.
 *
 * Deviation from the spec's file layout: this is a sibling class of `LibraryScanner` (selected by
 * `ScanService` from `libraries.kind`) rather than a strategy object inside it, so the phase 2
 * book scanner is untouched.
 */
import { randomUUID } from "node:crypto";
import { and, eq, inArray, isNotNull, isNull, lt, sql } from "drizzle-orm";
import type { Tx } from "../db/client.js";
import { immediate } from "../db/client.js";
import {
  albums,
  art,
  artists,
  files,
  genres,
  items,
  trackArtists,
  trackGenres,
  tracks,
} from "../db/schema.js";
import { redactUrls } from "../lib/redact.js";
import { ALBUM_VISIBLE } from "../music/visibility.js";
import { type StoreRegistry, singleStoreRegistry } from "../storage/registry.js";
import { probeInputFor } from "../storage/storage.js";
import {
  artFilesExist,
  buildCover,
  type CoverResult,
  type CoverSettings,
  SIDECAR_MAX_BYTES,
} from "./covers.js";
import { classifyKey, extensionOf, mimeForKey, normalizeEtag } from "./keys.js";
import { type AlbumGroup, type FolderGroup, groupFolders, splitByTags } from "./music-group.js";
import { reconcileGuestFolds } from "./music-guest.js";
import {
  type AlbumRecord,
  type ArtistInfo,
  MERGE_VERSION,
  mergeAlbum,
  wholeArtistKeys,
} from "./music-merge.js";
import { normName } from "./music-names.js";
import { type FileRelinkPlan, planFileRelinks } from "./music-relink.js";
import { normalizeTags, TAGS_VERSION, type TrackTags } from "./music-tags.js";
import type { ProbeOutcome, ProbeResult } from "./probe.js";
import { probeUrl } from "./probe.js";
import { heldStamps, holdIfLarge, notHeld } from "./purge-hold.js";
import { type LostItem, planRelinks } from "./relink.js";
import {
  assertOpen,
  chunks,
  emptyCounts,
  type Listed,
  MAX_WARNINGS,
  msg,
  normalizeScope,
  RETRY_FAILED_AFTER_MS,
  reconcileLedger,
  runPool,
  type ScanCounts,
  type ScanLibrary,
  type ScannerDeps,
  type ScanOptions,
  type ScanResult,
  type ScanStore,
  scopeSql,
  sha256,
  yieldTurn,
} from "./scanner.js";

type FileRow = typeof files.$inferSelect;
type ItemRow = typeof items.$inferSelect;

/** `<prefix>#<album>` (tag split) -> the folder key `<prefix>` (root: ``). Plain folder keys map to themselves. */
export function folderKeyOf(sourceKey: string): string {
  const m = /^(.*\/|)#[^/]*$/.exec(sourceKey);
  return m ? (m[1] ?? "") : sourceKey;
}

/**
 * Replace a track's genres (in tag order). A missing genre row is created; the first spelling seen
 * is its display name. `cache` maps norm names to genre ids for the surrounding transaction.
 */
export function setTrackGenres(
  tx: Tx,
  libraryId: string,
  trackId: string,
  names: readonly string[],
  cache: Map<string, string>,
): void {
  tx.delete(trackGenres).where(eq(trackGenres.trackId, trackId)).run();
  names.forEach((name, idx) => {
    const norm = normName(name);
    let id = cache.get(norm);
    if (!id) {
      tx.insert(genres)
        .values({ id: randomUUID(), libraryId, name, normName: norm })
        .onConflictDoNothing()
        .run();
      id = (
        tx
          .select({ id: genres.id })
          .from(genres)
          .where(and(eq(genres.libraryId, libraryId), eq(genres.normName, norm)))
          .get() as { id: string }
      ).id;
      cache.set(norm, id);
    }
    tx.insert(trackGenres).values({ trackId, genreId: id, idx }).run();
  });
}

/** An album's stored `mb_genres` JSON as names (NULL, or anything unusable, as none). */
export function parseMbGenres(json: string | null | undefined): string[] {
  if (!json) return [];
  try {
    const v: unknown = JSON.parse(json);
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

/**
 * Store a track's genres: its tag genres when the file has any (`has_tag_genres` = 1), else the
 * album's MusicBrainz genres.
 */
export function applyTrackGenres(
  tx: Tx,
  libraryId: string,
  trackId: string,
  tagGenres: readonly string[],
  mbGenres: readonly string[],
  cache: Map<string, string>,
): void {
  const hasTags = tagGenres.length > 0;
  tx.update(tracks).set({ hasTagGenres: hasTags }).where(eq(tracks.id, trackId)).run();
  setTrackGenres(tx, libraryId, trackId, hasTags ? tagGenres : mbGenres, cache);
}

/** The probe-failure guard needs at least this many probes in a run. */
export const PROBE_GUARD_MIN = 5;

interface ProbedFile {
  rel: string;
  key: string;
  outcome: ProbeOutcome;
}

interface ProbedFolder {
  group: FolderGroup;
  fingerprint: string;
  probed: ProbedFile[];
  okFiles: (ProbedFile & { outcome: { ok: true; result: ProbeResult } })[];
  tagsByRel: Map<string, TrackTags>;
}

export class MusicScanner {
  private readonly registry: StoreRegistry<ScanStore>;

  constructor(private readonly d: ScannerDeps) {
    const reg = d.registry ?? (d.store ? singleStoreRegistry(d.store) : undefined);
    if (!reg) throw new Error("MusicScanner needs a store or a registry");
    this.registry = reg;
  }

  private probe(store: ScanStore, key: string): Promise<ProbeOutcome> {
    if (this.d.probeFile) return this.d.probeFile(key);
    return (async () => {
      const t0 = performance.now();
      try {
        const input = await probeInputFor(store, key, this.d.settings.probeUrlTtlSec ?? 900);
        try {
          return await probeUrl(input.url, {
            ffprobePath: this.d.settings.ffprobePath,
            timeoutMs: this.d.settings.probeTimeoutMs,
            userAgent: `SoundBucket/${this.d.settings.version}`,
          });
        } finally {
          input.release();
        }
      } finally {
        this.d.metrics.probeDuration.observe({ tool: "ffprobe" }, (performance.now() - t0) / 1000);
      }
    })();
  }

  private coverSettings(): CoverSettings {
    const s = this.d.settings;
    return {
      ffmpegPath: s.ffmpegPath,
      timeoutMs: s.probeTimeoutMs,
      artDir: s.artDir,
      userAgent: `SoundBucket/${s.version}`,
      observe: (sec) => this.d.metrics.probeDuration.observe({ tool: "ffmpeg" }, sec),
    };
  }

  /** Run one scan. Never throws: a failure is returned (and the DB is untouched for a bad listing). */
  async scan(lib: ScanLibrary, opts: ScanOptions): Promise<ScanResult & { warnings: string[] }> {
    const { db, now } = this.d;
    const counts = emptyCounts();
    const warnings: string[] = [];
    const warn = (m: string) => {
      if (warnings.length < MAX_WARNINGS) warnings.push(redactUrls(m).slice(0, 500));
    };
    try {
      const scope = normalizeScope(opts.scope);
      const fullScope = scope ? scope.map((s) => lib.prefix + s) : null;
      const store = this.registry.forLibrary({
        id: lib.id,
        bucket: lib.bucket ?? null,
        storageType: lib.storageType,
      });
      // Artists the scope's albums reference before the scan: the only ones a scoped cleanup may drop.
      const scopeArtists = fullScope ? this.artistsInScope(lib.id, fullScope) : null;
      // --- 2. list ------------------------------------------------------------------------------
      const listing = new Map<string, Listed>();
      try {
        for (const listPrefix of fullScope ?? [lib.prefix]) {
          for await (const o of store.list(listPrefix)) {
            counts.listed++;
            listing.set(o.key, {
              key: o.key,
              size: o.size,
              etag: normalizeEtag(o.etag),
              lastModified: o.lastModified ? o.lastModified.getTime() : null,
            });
          }
        }
      } catch (err) {
        return { ok: false, error: `listing failed: ${redactUrls(msg(err))}`, counts, warnings };
      }

      // --- 3. classify --------------------------------------------------------------------------
      const audio = new Map<string, Listed>();
      const coverRel: string[] = [];
      for (const l of listing.values()) {
        const rel = l.key.slice(lib.prefix.length);
        const kind = classifyKey(rel, "music");
        if (kind === "audio") {
          if (l.size === 0) warn(`${l.key}: zero-byte audio file skipped`);
          else audio.set(l.key, l);
        } else if (kind === "cover") coverRel.push(rel);
      }

      // --- 4. diff ------------------------------------------------------------------------------
      let state = this.loadState(lib.id, fullScope);
      let diff = this.diff(audio, state.filesByKey);

      // --- 5. group (folder pass) -----------------------------------------------------------------
      const groups = groupFolders(
        lib.prefix,
        [...audio.keys()].map((k) => k.slice(lib.prefix.length)),
        coverRel,
      );
      for (const g of groups) for (const w of g.warnings) warn(w);
      const folderKey = (g: FolderGroup) => (g.folderRel === "" ? "" : g.sourceKey);
      const fullKey = (rel: string) => lib.prefix + rel;

      // --- 6a. album re-link ----------------------------------------------------------------------
      const lost: LostItem[] = [];
      for (const [itemId, rows] of state.filesByItem) {
        if (rows.length === 0 || rows.some((r) => audio.has(r.key))) continue;
        lost.push({
          itemId,
          files: rows.map((r) => ({ size: r.size, etag: r.etag, missingSince: r.missingSince })),
        });
      }
      const newGroups = groups
        .filter(
          (g) =>
            !g.forceSplit &&
            !state.itemsByFolder.has(folderKey(g)) &&
            g.audioRels.every((r) => !state.filesByKey.has(fullKey(r))),
        )
        .map((g) => ({
          sourceKey: g.sourceKey,
          files: g.audioRels.map((r) => {
            const l = audio.get(fullKey(r)) as Listed;
            return { size: l.size, etag: l.etag };
          }),
        }));
      const albumPlan =
        lost.length > 0 && newGroups.length > 0
          ? planRelinks({
              groups: newGroups,
              lost,
              now: now(),
              graceMs: this.d.settings.missingGraceMs,
            })
          : { relinks: [], ambiguous: [] };
      for (const a of albumPlan.ambiguous) {
        warn(
          `relink ambiguous: ${a.sourceKey} matches ${a.lostItems} lost album(s) and ${a.newBooks} new album(s)`,
        );
      }
      const albumRelinkedFileIds = new Set<string>();
      for (const r of albumPlan.relinks)
        for (const f of state.filesByItem.get(r.itemId) ?? []) albumRelinkedFileIds.add(f.id);

      // --- 6b. file re-link -------------------------------------------------------------------------
      const claimed = new Set(
        albumPlan.relinks.flatMap((r) => {
          const g = groups.find((x) => x.sourceKey === r.sourceKey);
          return g ? g.audioRels.map(fullKey) : [];
        }),
      );
      const lostFiles = [...state.filesByKey.values()].filter(
        (f) => !audio.has(f.key) && state.trackFileIds.has(f.id) && !albumRelinkedFileIds.has(f.id),
      );
      const newFiles = [...audio.values()].filter(
        (l) => !state.filesByKey.has(l.key) && !claimed.has(l.key),
      );
      const filePlan: FileRelinkPlan =
        lostFiles.length > 0 && newFiles.length > 0
          ? planFileRelinks({
              newFiles: newFiles.map((l) => ({ key: l.key, size: l.size, etag: l.etag })),
              lost: lostFiles.map((f) => ({
                id: f.id,
                size: f.size,
                etag: f.etag,
                missingSince: f.missingSince,
              })),
              now: now(),
              graceMs: this.d.settings.missingGraceMs,
            })
          : { relinks: [], ambiguous: [] };
      if (filePlan.ambiguous.length > 0) {
        const n = new Set(filePlan.ambiguous.map((a) => a.key)).size;
        warn(
          `relink ambiguous: ${n} new file(s) match several lost files; nothing re-linked for them`,
        );
      }
      const fileRelinkedIds = new Set(filePlan.relinks.map((r) => r.fileId));

      // --- guard, evaluated before anything is written ------------------------------------------------
      const missingNow = diff.missing.filter(
        (r) => !albumRelinkedFileIds.has(r.id) && !fileRelinkedIds.has(r.id),
      );
      const known = [...state.filesByKey.values()].filter((r) => r.missingSince === null).length;
      const confirmed = opts.confirmedGone;
      const unconfirmed = confirmed ? missingNow.filter((r) => !confirmed.has(r.key)) : missingNow;
      const refuse =
        (audio.size === 0 && known > 0 && unconfirmed.length > 0) ||
        (unconfirmed.length > 20 && unconfirmed.length > known / 2);
      if (refuse && !opts.force) {
        return {
          ok: false,
          error: `refusing to mark ${unconfirmed.length} of ${known} files missing`,
          counts,
          warnings,
        };
      }
      if (confirmed && unconfirmed.length < missingNow.length) {
        this.d.logger.info(
          { libraryId: lib.id, confirmed: missingNow.length - unconfirmed.length },
          "missing-files guard bypassed for files the Drive change feed reported removed",
        );
      }

      // --- execute re-links, then re-read the state -----------------------------------------------------
      for (const r of albumPlan.relinks) {
        const g = groups.find((x) => x.sourceKey === r.sourceKey) as FolderGroup;
        this.relinkAlbum(r.itemId, g, audio, fullKey, state.filesByItem.get(r.itemId) ?? []);
        counts.relinked++;
        this.d.metrics.scanRelinked.inc();
        this.d.logger.info({ itemId: r.itemId, to: r.sourceKey }, "album re-linked after rename");
      }
      if (filePlan.relinks.length > 0) {
        immediate(db, (tx) => {
          for (const r of filePlan.relinks) {
            const l = audio.get(r.key) as Listed;
            tx.update(files)
              .set({
                key: l.key,
                size: l.size,
                etag: l.etag,
                lastModified: l.lastModified,
                mime: mimeForKey(l.key),
                missingSince: null,
              })
              .where(eq(files.id, r.fileId))
              .run();
          }
        });
        counts.filesRelinked = filePlan.relinks.length;
        this.d.logger.info(
          { files: filePlan.relinks.length },
          "music files re-linked after rename",
        );
      }
      if (albumPlan.relinks.length > 0 || filePlan.relinks.length > 0) {
        state = this.loadState(lib.id, fullScope);
        diff = this.diff(audio, state.filesByKey);
      }
      counts.new = diff.fresh.length;
      counts.changed = diff.changed.length;
      counts.unchanged = diff.unchanged;
      counts.missing = diff.missing.length;

      // --- 6/7/8/9. process folders ---------------------------------------------------------------------
      const todo: { group: FolderGroup; fingerprint: string }[] = [];
      const touch: { id: string; lastModified: number | null }[] = [];
      const now0 = now();
      for (const g of groups) {
        const folderItems = state.itemsByFolder.get(folderKey(g)) ?? [];
        const rows = g.audioRels.map((r) => state.filesByKey.get(fullKey(r)));
        const cover = g.coverRel ? listing.get(fullKey(g.coverRel)) : undefined;
        const fingerprint = sha256(
          [
            ...g.audioRels.map((r) => {
              const l = audio.get(fullKey(r)) as Listed;
              return `${fullKey(r)}|${l.etag ?? ""}|${l.size}`;
            }),
            ...(cover && g.coverRel ? [`${fullKey(g.coverRel)}|${cover.etag ?? ""}`] : []),
          ]
            .sort()
            .join("\n"),
        );
        const anyPending = rows.some((r) => r?.probeStatus === "pending");
        const retryFailed = rows.some(
          (r) =>
            r?.probeStatus === "failed" &&
            now0 - (r.probeAttemptedAt ?? 0) >= RETRY_FAILED_AFTER_MS,
        );
        let needs: boolean;
        if (folderItems.length === 0) {
          const allFailedRecently =
            rows.length > 0 &&
            rows.every(
              (r) =>
                r?.probeStatus === "failed" &&
                now0 - (r.probeAttemptedAt ?? 0) < RETRY_FAILED_AFTER_MS,
            );
          needs = opts.full || !allFailedRecently;
        } else {
          const artMissing = folderItems.some((it) => {
            if (!it.coverArtId) return false;
            const a = db
              .select({ hash: art.hash })
              .from(art)
              .where(eq(art.id, it.coverArtId))
              .get();
            return a ? !artFilesExist(this.d.settings.artDir, a.hash) : false;
          });
          needs =
            opts.full ||
            anyPending ||
            retryFailed ||
            artMissing ||
            folderItems.some(
              (it) => it.fingerprint !== fingerprint || state.staleItemIds.has(it.id),
            );
        }
        if (needs) {
          todo.push({ group: g, fingerprint });
          continue;
        }
        for (const r of rows) {
          const l = r ? audio.get(r.key) : undefined;
          if (r && l && l.lastModified !== r.lastModified)
            touch.push({ id: r.id, lastModified: l.lastModified });
        }
      }
      if (touch.length > 0) {
        immediate(db, (tx) => {
          for (const t of touch)
            tx.update(files).set({ lastModified: t.lastModified }).where(eq(files.id, t.id)).run();
        });
      }

      // Probe phase first (nothing written), then the probe-failure guard, then the write phase.
      const commits: (() => void)[] = [];
      const probedFolders: ProbedFolder[] = [];
      await runPool(todo, this.d.settings.probeConcurrency, async (job) => {
        try {
          probedFolders.push(
            await this.probeFolder(store, lib, job.group, job.fingerprint, counts, warn),
          );
        } catch (err) {
          warn(`${job.group.sourceKey}: ${msg(err)}`);
          this.d.logger.warn(
            { source: job.group.sourceKey, err: redactUrls(msg(err)) },
            "album failed",
          );
        }
      });
      if (
        counts.probed >= PROBE_GUARD_MIN &&
        counts.probeFailed * 2 > counts.probed &&
        !opts.force
      ) {
        return {
          ok: false,
          error: `refusing to write: ${counts.probeFailed} of ${counts.probed} probes failed`,
          counts,
          warnings,
        };
      }
      // Merge phase: `/` in an artist value splits only around a known artist, so collect what is
      // known first: the library's artists plus every whole artist value in this scan batch.
      const knownArtists = new Set<string>(
        this.d.db
          .select({ n: artists.normName })
          .from(artists)
          .where(eq(artists.libraryId, lib.id))
          .all()
          .map((r) => r.n),
      );
      for (const pf of probedFolders)
        for (const tags of pf.tagsByRel.values())
          for (const k of wholeArtistKeys(tags)) knownArtists.add(k);
      probedFolders.sort((a, b) => a.group.sourceKey.localeCompare(b.group.sourceKey));
      await runPool(probedFolders, this.d.settings.probeConcurrency, async (pf) => {
        try {
          commits.push(await this.finishFolder(store, lib, pf, knownArtists, audio, listing, warn));
        } catch (err) {
          warn(`${pf.group.sourceKey}: ${msg(err)}`);
          this.d.logger.warn(
            { source: pf.group.sourceKey, err: redactUrls(msg(err)) },
            "album failed",
          );
        }
      });
      // Each album is its own transaction; give the event loop a turn between them so playback,
      // /healthz and other requests are served during a long rewrite.
      for (const commit of commits) {
        await yieldTurn();
        assertOpen(this.d.db);
        try {
          commit();
        } catch (err) {
          warn(msg(err));
          this.d.logger.warn({ err: redactUrls(msg(err)) }, "album write failed");
        }
      }

      // Tracks stored under an older tag version whose folder needed no rewrite: re-read their tags.
      await this.backfillTags(store, lib, audio, fullScope, warn);

      // --- 10. missing, purge, cleanup -------------------------------------------------------------------
      counts.purged = this.markMissingAndPurge(
        lib.id,
        audio,
        diff.missing.filter((r) => !albumRelinkedFileIds.has(r.id) && !fileRelinkedIds.has(r.id)),
        listing,
        fullScope,
        scopeArtists,
        (n) => warn(`purge of ${n} missing files held: an admin must release or cancel the hold`),
      );
      counts.items =
        this.d.db.get<{ n: number }>(
          sql`SELECT count(*) AS n FROM items WHERE library_id = ${lib.id} AND ${ALBUM_VISIBLE}`,
        )?.n ?? 0;

      const m = this.d.metrics.scanFiles;
      m.inc({ outcome: "new" }, counts.new);
      m.inc({ outcome: "changed" }, counts.changed);
      m.inc({ outcome: "unchanged" }, counts.unchanged);
      m.inc({ outcome: "missing" }, counts.missing);
      m.inc({ outcome: "probe_failed" }, counts.probeFailed);
      m.inc({ outcome: "purged" }, counts.purged);
      m.inc({ outcome: "relinked_file" }, counts.filesRelinked ?? 0);
      return { ok: true, counts, warnings };
    } catch (err) {
      return { ok: false, error: redactUrls(msg(err)), counts, warnings };
    }
  }

  /**
   * Re-read the tags of tracks stored with an older `TAGS_VERSION` (headers only, same probe path
   * and concurrency as a scan) and store what the newer version reads: today the genres. Nothing
   * else about the track, its album, its id or anyone's plays and playlists is touched. A probe that
   * fails leaves the track on the old version, so the next scan tries it again.
   */
  private async backfillTags(
    store: ScanStore,
    lib: ScanLibrary,
    audio: Map<string, Listed>,
    fullScope: string[] | null,
    warn: (m: string) => void,
  ): Promise<void> {
    const stale = this.d.db
      .select({ trackId: tracks.id, key: files.key })
      .from(tracks)
      .innerJoin(files, eq(files.id, tracks.fileId))
      .where(
        and(
          eq(tracks.libraryId, lib.id),
          lt(tracks.tagsVersion, TAGS_VERSION),
          eq(files.probeStatus, "ok"),
          isNull(files.missingSince),
          scopeSql(files.key, fullScope),
        ),
      )
      .all()
      .filter((r) => audio.has(r.key));
    if (stale.length === 0) return;
    const done: { trackId: string; genres: string[] }[] = [];
    let failed = 0;
    await runPool(stale, this.d.settings.probeConcurrency, async (r) => {
      let outcome: ProbeOutcome;
      try {
        outcome = await this.probe(store, r.key);
      } catch (err) {
        outcome = { ok: false, error: redactUrls(msg(err)).slice(-300) };
      }
      if (outcome.ok) {
        done.push({ trackId: r.trackId, genres: normalizeTags(outcome.result.tags).genres });
      } else {
        failed++;
        this.d.logger.debug({ key: r.key, err: outcome.error }, "tag re-read failed");
      }
    });
    if (failed > 0)
      warn(`tags could not be re-read for ${failed} file(s); retried on the next scan`);
    for (const part of chunks(done)) {
      try {
        immediate(this.d.db, (tx) => {
          const genreIds = new Map<string, string>();
          for (const d of part) {
            const mb = tx
              .select({ g: albums.mbGenres })
              .from(tracks)
              .innerJoin(albums, eq(albums.itemId, tracks.albumItemId))
              .where(eq(tracks.id, d.trackId))
              .get();
            applyTrackGenres(tx, lib.id, d.trackId, d.genres, parseMbGenres(mb?.g), genreIds);
            tx.update(tracks)
              .set({ tagsVersion: TAGS_VERSION })
              .where(eq(tracks.id, d.trackId))
              .run();
          }
        });
      } catch (err) {
        warn(msg(err));
        this.d.logger.warn({ err: redactUrls(msg(err)) }, "tag backfill write failed");
      }
    }
    this.d.logger.info({ tracks: done.length, failed }, "tags re-read for genres");
  }

  // --- state --------------------------------------------------------------------------------------

  /** Ids of the artists referenced by the albums (and their tracks) inside the scope. */
  private artistsInScope(libraryId: string, fullScope: string[]): Set<string> {
    const rows = this.d.db.all<{ id: string }>(
      sql`SELECT a.album_artist_id AS id FROM albums a JOIN items i ON i.id = a.item_id WHERE i.library_id = ${libraryId} AND ${scopeSql(sql.raw("i.source_key"), fullScope)}
          UNION SELECT ta.artist_id AS id FROM track_artists ta JOIN tracks t ON t.id = ta.track_id JOIN items i ON i.id = t.album_item_id WHERE i.library_id = ${libraryId} AND ${scopeSql(sql.raw("i.source_key"), fullScope)}`,
    );
    return new Set(rows.map((r) => r.id));
  }

  /** Files and albums of the library; with a scope, only those whose key or source key is in it. */
  private loadState(libraryId: string, fullScope: string[] | null) {
    const { db } = this.d;
    const fileRows = db
      .select()
      .from(files)
      .where(and(eq(files.libraryId, libraryId), scopeSql(files.key, fullScope)))
      .all();
    const filesByKey = new Map(fileRows.map((r) => [r.key, r]));
    const filesById = new Map(fileRows.map((r) => [r.id, r]));
    const itemRows = db
      .select()
      .from(items)
      .where(
        and(
          eq(items.libraryId, libraryId),
          eq(items.kind, "album"),
          scopeSql(items.sourceKey, fullScope),
        ),
      )
      .all();
    const itemIds = new Set(itemRows.map((r) => r.id));
    const itemsByFolder = new Map<string, ItemRow[]>();
    for (const it of itemRows) {
      const k = folderKeyOf(it.sourceKey);
      const l = itemsByFolder.get(k);
      if (l) l.push(it);
      else itemsByFolder.set(k, [it]);
    }
    const links = db
      .select({
        itemId: sql<string>`coalesce(${tracks.originItemId}, ${tracks.albumItemId})`,
        fileId: tracks.fileId,
      })
      .from(tracks)
      .where(eq(tracks.libraryId, libraryId))
      .all();
    const filesByItem = new Map<string, FileRow[]>();
    const trackFileIds = new Set<string>();
    for (const l of links) {
      if (fullScope && !itemIds.has(l.itemId)) continue;
      trackFileIds.add(l.fileId);
      const f = filesById.get(l.fileId);
      if (!f) continue;
      const list = filesByItem.get(l.itemId);
      if (list) list.push(f);
      else filesByItem.set(l.itemId, [f]);
    }
    // Albums merged with an older rule set (e.g. before `/` splitting) are re-merged: the stored
    // data keeps no tags, so that means a re-probe of the album's files.
    const staleItemIds = new Set(
      db
        .select({ itemId: albums.itemId })
        .from(albums)
        .innerJoin(items, eq(items.id, albums.itemId))
        .where(
          and(
            eq(items.libraryId, libraryId),
            lt(albums.mergeVersion, MERGE_VERSION),
            scopeSql(items.sourceKey, fullScope),
          ),
        )
        .all()
        .map((r) => r.itemId),
    );
    return { filesByKey, itemsByFolder, filesByItem, trackFileIds, staleItemIds };
  }

  private diff(audio: Map<string, Listed>, byKey: Map<string, FileRow>) {
    const fresh: Listed[] = [];
    const changed: Listed[] = [];
    let unchanged = 0;
    for (const l of audio.values()) {
      const r = byKey.get(l.key);
      if (!r) fresh.push(l);
      else if (r.etag !== l.etag || r.size !== l.size || r.lastModified !== l.lastModified)
        changed.push(l);
      else unchanged++;
    }
    const missing = [...byKey.values()].filter((r) => r.missingSince === null && !audio.has(r.key));
    return { fresh, changed, unchanged, missing };
  }

  private relinkAlbum(
    itemId: string,
    group: FolderGroup,
    audio: Map<string, Listed>,
    fullKey: (rel: string) => string,
    oldRows: FileRow[],
  ): void {
    const pool = new Map<string, FileRow[]>();
    for (const r of oldRows) {
      const sig = `${r.size}|${r.etag}`;
      const list = pool.get(sig);
      if (list) list.push(r);
      else pool.set(sig, [r]);
    }
    immediate(this.d.db, (tx) => {
      for (const rel of group.audioRels) {
        const key = fullKey(rel);
        const l = audio.get(key) as Listed;
        const row = pool.get(`${l.size}|${l.etag}`)?.shift();
        if (!row) throw new Error("re-link: file signature mismatch");
        tx.update(files)
          .set({
            key,
            size: l.size,
            etag: l.etag,
            lastModified: l.lastModified,
            mime: mimeForKey(key),
            missingSince: null,
          })
          .where(eq(files.id, row.id))
          .run();
      }
      tx.update(items)
        .set({ sourceKey: group.sourceKey, fingerprint: "", updatedAt: this.d.now() })
        .where(eq(items.id, itemId))
        .run();
    });
  }

  // --- one folder -----------------------------------------------------------------------------------

  /** Probe one folder (nothing written). */
  private async probeFolder(
    store: ScanStore,
    lib: ScanLibrary,
    group: FolderGroup,
    fingerprint: string,
    counts: ScanCounts,
    warn: (m: string) => void,
  ): Promise<ProbedFolder> {
    const prefix = lib.prefix;
    const probed: ProbedFile[] = [];
    for (const rel of group.audioRels) {
      const key = prefix + rel;
      let outcome: ProbeOutcome;
      try {
        outcome = await this.probe(store, key);
      } catch (err) {
        outcome = { ok: false, error: redactUrls(msg(err)).slice(-300) };
      }
      counts.probed++;
      if (outcome.ok) {
        if (outcome.result.codec === "alac") {
          outcome = { ok: false, error: "unsupported codec alac" };
          warn(`unsupported codec alac: ${key}`);
        } else if (outcome.result.durationMs === null || outcome.result.durationMs <= 0) {
          outcome = { ok: false, error: "no duration in probe result" };
        }
      }
      if (!outcome.ok) {
        counts.probeFailed++;
        if (outcome.error !== "unsupported codec alac")
          warn(`${key}: probe failed: ${outcome.error}`);
      }
      probed.push({ rel, key, outcome });
    }
    const okFiles = probed.filter(
      (p): p is ProbedFile & { outcome: { ok: true; result: ProbeResult } } => p.outcome.ok,
    );
    const tagsByRel = new Map<string, TrackTags>(
      okFiles.map((p) => [p.rel, normalizeTags(p.outcome.result.tags)]),
    );
    return { group, fingerprint, probed, okFiles, tagsByRel };
  }

  /**
   * Merge and build covers for one probed folder; returns the write step, which touches the DB.
   * `known`: normalised artist names the `/` split may rely on (library artists plus whole
   * artists seen anywhere in this scan).
   */
  private async finishFolder(
    store: ScanStore,
    lib: ScanLibrary,
    pf: ProbedFolder,
    known: ReadonlySet<string>,
    audio: Map<string, Listed>,
    listing: Map<string, Listed>,
    warn: (m: string) => void,
  ): Promise<() => void> {
    const t = this.d.now();
    const prefix = lib.prefix;
    const { group, fingerprint, probed, okFiles, tagsByRel } = pf;

    // Tag pass: a folder holding several albums is split by album tag.
    const albumGroups: AlbumGroup[] = splitByTags(
      { ...group, audioRels: okFiles.map((p) => p.rel) },
      new Map(okFiles.map((p) => [p.rel, tagsByRel.get(p.rel)?.album ?? null])),
    );
    // A failed probe of an unchanged, previously good file is transient: keep the old data and
    // leave the folder as it is; only the attempt and the error are recorded.
    const keptGood = probed.some(
      (p) => !p.outcome.ok && this.keepsPriorProbe(lib.id, p.key, audio.get(p.key) as Listed),
    );
    if (okFiles.length === 0 || keptGood) {
      if (keptGood)
        warn(`${group.sourceKey}: probe failed for a known-good file; folder left as is`);
      return () => {
        immediate(this.d.db, (tx) => {
          for (const p of probed)
            this.upsertFile(tx, lib.id, p.key, audio.get(p.key) as Listed, p.outcome, t);
        });
      };
    }

    const records = albumGroups.map((ag) => {
      const rec = mergeAlbum(
        ag.rels.map((rel) => ({
          rel,
          tags: tagsByRel.get(rel) as TrackTags,
          discFolder: ag.discByRel.get(rel) ?? null,
        })),
        ag.hints,
        known,
      );
      return { ag, rec };
    });
    const byRel = new Map(probed.map((p) => [p.rel, p]));
    const covers = new Map<string, CoverResult | null>();
    /** Albums that still have a cover source (sidecar or attached picture), extraction aside. */
    const coverSources = new Set<string>();
    for (const { ag, rec } of records) {
      const first = rec.tracks
        .map((tr) => byRel.get(tr.rel))
        .find(
          (p): p is ProbedFile & { outcome: { ok: true; result: ProbeResult } } =>
            !!p?.outcome.ok && p.outcome.result.attachedPicStream !== null,
        );
      covers.set(ag.sourceKey, await this.makeCover(store, ag, prefix, listing, first, warn));
      if ((ag.coverRel && listing.has(prefix + ag.coverRel)) || first)
        coverSources.add(ag.sourceKey);
    }

    return () => {
      immediate(this.d.db, (tx) => {
        const fileIds = new Map<string, string>();
        for (const p of probed)
          fileIds.set(
            p.rel,
            this.upsertFile(tx, lib.id, p.key, audio.get(p.key) as Listed, p.outcome, t),
          );
        for (const { ag, rec } of records) {
          this.writeAlbum(
            tx,
            lib.id,
            ag,
            rec,
            fingerprint,
            fileIds,
            byRel,
            covers.get(ag.sourceKey) ?? null,
            coverSources.has(ag.sourceKey),
            t,
          );
        }
      });
      this.d.logger.debug(
        { source: group.sourceKey, albums: albumGroups.length },
        "folder written",
      );
    };
  }

  /** True when the stored row is a good probe of the very same bytes (etag and size unchanged). */
  private keepsPriorProbe(libraryId: string, key: string, l: Listed): boolean {
    const row = this.d.db
      .select()
      .from(files)
      .where(and(eq(files.libraryId, libraryId), eq(files.key, key)))
      .get();
    return !!row && row.probeStatus === "ok" && row.etag === l.etag && row.size === l.size;
  }

  private writeAlbum(
    tx: Tx,
    libraryId: string,
    ag: AlbumGroup,
    rec: AlbumRecord,
    fingerprint: string,
    fileIds: Map<string, string>,
    byRel: Map<string, ProbedFile>,
    cover: CoverResult | null,
    hasCoverSource: boolean,
    t: number,
  ): void {
    const existing = tx
      .select()
      .from(items)
      .where(and(eq(items.libraryId, libraryId), eq(items.sourceKey, ag.sourceKey)))
      .get();
    const itemId = existing?.id ?? randomUUID();
    const existingAlbum = existing
      ? tx.select().from(albums).where(eq(albums.itemId, itemId)).get()
      : undefined;

    const artistCache = new Map<string, string>();
    const artistId = (info: ArtistInfo): string => {
      const norm = normName(info.name);
      const hit = artistCache.get(norm);
      if (hit) return hit;
      tx.insert(artists)
        .values({
          id: randomUUID(),
          libraryId,
          name: info.name,
          normName: norm,
          sortName: info.sortName,
          mbid: info.mbid,
          createdAt: t,
        })
        .onConflictDoNothing()
        .run();
      const row = tx
        .select({ id: artists.id, mbid: artists.mbid })
        .from(artists)
        .where(and(eq(artists.libraryId, libraryId), eq(artists.normName, norm)))
        .get() as { id: string; mbid: string | null };
      if (!row.mbid && info.mbid)
        tx.update(artists).set({ mbid: info.mbid }).where(eq(artists.id, row.id)).run();
      artistCache.set(norm, row.id);
      return row.id;
    };

    let coverArtId: string | null = null;
    if (cover) {
      tx.insert(art)
        .values({
          id: randomUUID(),
          hash: cover.hash,
          source: cover.source,
          width: cover.width,
          height: cover.height,
          createdAt: t,
        })
        .onConflictDoNothing()
        .run();
      coverArtId =
        tx.select({ id: art.id }).from(art).where(eq(art.hash, cover.hash)).get()?.id ?? null;
    } else if (existing?.coverArtId) {
      // A Cover Art Archive cover survives a rescan that finds no local art, and any existing
      // cover survives a failed extraction while a cover source still exists.
      const a = tx.select().from(art).where(eq(art.id, existing.coverArtId)).get();
      if (a && (a.source === "caa" || hasCoverSource)) coverArtId = a.id;
    }

    const aaId = artistId(rec.albumArtist);
    const duration = rec.tracks.reduce((n, tr) => {
      const p = byRel.get(tr.rel);
      return n + (p?.outcome.ok ? (p.outcome.result.durationMs ?? 0) : 0);
    }, 0);
    tx.insert(items)
      .values({
        id: itemId,
        libraryId,
        kind: "album",
        sourceKey: ag.sourceKey,
        title: rec.title,
        sortTitle: rec.sortTitle,
        coverArtId,
        durationMs: duration,
        fingerprint,
        addedAt: t,
        updatedAt: t,
        missingSince: null,
      })
      .onConflictDoUpdate({
        target: [items.libraryId, items.sourceKey],
        set: {
          title: rec.title,
          sortTitle: rec.sortTitle,
          coverArtId,
          durationMs: duration,
          fingerprint,
          updatedAt: t,
          missingSince: null,
        },
      })
      .run();
    const albumValues = {
      albumArtistId: aaId,
      year: rec.year ?? existingAlbum?.year ?? null,
      type: rec.type ?? existingAlbum?.type ?? null,
      compilation: rec.compilation,
      discCount: rec.discCount,
      mbidRelease: rec.mbidRelease ?? existingAlbum?.mbidRelease ?? null,
      mbidReleaseGroup: rec.mbidReleaseGroup ?? existingAlbum?.mbidReleaseGroup ?? null,
      mbStatus: "pending" as const,
      mergeVersion: MERGE_VERSION,
    };
    tx.insert(albums)
      .values({ itemId, ...albumValues })
      .onConflictDoUpdate({ target: albums.itemId, set: albumValues })
      .run();

    const trackIds: string[] = [];
    const rewritten: { id: string; title: string; artists: string }[] = [];
    const involved = new Map<string, string>([[aaId, rec.albumArtist.name]]);
    const genreIds = new Map<string, string>();
    // `mb_genres` is never part of `albumValues`; the stored value is the fallback for untagged files.
    const mbGenres = parseMbGenres(
      tx.select({ g: albums.mbGenres }).from(albums).where(eq(albums.itemId, itemId)).get()?.g,
    );
    let foldedInto: string | null = null;
    for (const tr of rec.tracks) {
      const fileId = fileIds.get(tr.rel) as string;
      const p = byRel.get(tr.rel);
      const durationMs = p?.outcome.ok ? (p.outcome.result.durationMs ?? 0) : 0;
      const values = {
        libraryId,
        fileId,
        disc: tr.disc,
        number: tr.number,
        title: tr.title,
        sortTitle: tr.sortTitle,
        durationMs,
        mbidRecording: tr.mbidRecording,
        tagsVersion: TAGS_VERSION,
      };
      tx.insert(tracks)
        .values({ id: randomUUID(), addedAt: t, albumItemId: itemId, ...values })
        .onConflictDoUpdate({
          target: tracks.fileId,
          // A track folded out of this folder into a main album (music-guest.ts) stays there.
          set: {
            ...values,
            albumItemId: sql`CASE WHEN ${tracks.originItemId} = ${itemId} THEN ${tracks.albumItemId} ELSE ${itemId} END`,
            originItemId: sql`CASE WHEN ${tracks.originItemId} = ${itemId} THEN ${tracks.originItemId} ELSE NULL END`,
          },
        })
        .run();
      const stored = tx
        .select({ id: tracks.id, albumItemId: tracks.albumItemId })
        .from(tracks)
        .where(eq(tracks.fileId, fileId))
        .get() as { id: string; albumItemId: string };
      const trackId = stored.id;
      if (stored.albumItemId !== itemId) foldedInto = stored.albumItemId;
      trackIds.push(trackId);
      const credits = tr.artists.map((a, idx) => {
        const id = artistId(a);
        involved.set(id, a.name);
        return { trackId, artistId: id, idx };
      });
      // Rewrite the credits only when they differ: each row change fires the triggers that keep
      // `tracks.first_artist_sort`, and a rescan nearly always finds the same artists.
      const current = tx
        .select({ artistId: trackArtists.artistId, idx: trackArtists.idx })
        .from(trackArtists)
        .where(eq(trackArtists.trackId, trackId))
        .orderBy(trackArtists.idx)
        .all();
      const same =
        current.length === credits.length &&
        current.every((c, i) => c.idx === credits[i]?.idx && c.artistId === credits[i]?.artistId);
      if (!same) {
        tx.delete(trackArtists).where(eq(trackArtists.trackId, trackId)).run();
        for (const c of credits) tx.insert(trackArtists).values(c).run();
      }
      applyTrackGenres(tx, libraryId, trackId, tr.genres, mbGenres, genreIds);
      rewritten.push({
        id: trackId,
        title: tr.title,
        artists: tr.artists.map((a) => a.name).join(" "),
      });
    }

    // Search rows are rewritten in the same transaction as the entities. A guest album folded
    // into a main album has no row of its own and its tracks carry the main album's title.
    const shownTitle = foldedInto
      ? (tx.select({ t: items.title }).from(items).where(eq(items.id, foldedInto)).get()?.t ??
        rec.title)
      : rec.title;
    // One DELETE for the album row, its tracks and its artists: the FTS table cannot use its
    // UNINDEXED columns, so each DELETE reads every row. Ids are UUIDs, unique across entity types.
    for (const part of chunks([itemId, ...trackIds, ...involved.keys()])) {
      tx.run(
        sql`DELETE FROM music_search WHERE entity_type IN ('album', 'track', 'artist') AND entity_id IN (${sql.join(
          part.map((i) => sql`${i}`),
          sql`, `,
        )})`,
      );
    }
    if (!foldedInto) {
      tx.run(
        sql`INSERT INTO music_search (entity_type, entity_id, library_id, title, artist, album) VALUES ('album', ${itemId}, ${libraryId}, ${rec.title}, ${rec.albumArtist.name}, ${rec.title})`,
      );
    }
    for (const r of rewritten) {
      tx.run(
        sql`INSERT INTO music_search (entity_type, entity_id, library_id, title, artist, album) VALUES ('track', ${r.id}, ${libraryId}, ${r.title}, ${r.artists}, ${shownTitle})`,
      );
    }
    for (const [id, name] of involved) {
      tx.run(
        sql`INSERT INTO music_search (entity_type, entity_id, library_id, title, artist, album) VALUES ('artist', ${id}, ${libraryId}, ${name}, '', '')`,
      );
    }
  }

  private upsertFile(
    tx: Tx,
    libraryId: string,
    key: string,
    l: Listed,
    outcome: ProbeOutcome,
    t: number,
  ): string {
    const existing = tx
      .select()
      .from(files)
      .where(and(eq(files.libraryId, libraryId), eq(files.key, key)))
      .get();
    const id = existing?.id ?? randomUUID();
    const probe = outcome.ok
      ? {
          durationMs: outcome.result.durationMs,
          codec: outcome.result.codec,
          bitrate: outcome.result.bitrate,
          sampleRate: outcome.result.sampleRate,
          channels: outcome.result.channels,
          probeStatus: "ok" as const,
          probeError: null,
          probedAt: t,
        }
      : existing &&
          existing.probeStatus === "ok" &&
          existing.etag === l.etag &&
          existing.size === l.size
        ? // Same bytes, transient failure: keep the good probe, record only the error.
          { probeError: outcome.error }
        : { probeStatus: "failed" as const, probeError: outcome.error };
    const base = {
      etag: l.etag,
      size: l.size,
      lastModified: l.lastModified,
      mime: mimeForKey(key),
      probeAttemptedAt: t,
      missingSince: null,
      ...probe,
    };
    tx.insert(files)
      .values({ id, libraryId, key, firstSeenAt: t, ...base })
      .onConflictDoUpdate({ target: [files.libraryId, files.key], set: base })
      .run();
    return (
      tx
        .select({ id: files.id })
        .from(files)
        .where(and(eq(files.libraryId, libraryId), eq(files.key, key)))
        .get() as { id: string }
    ).id;
  }

  /** Sidecar image first, else the first track (play order) with an attached picture. */
  private async makeCover(
    store: ScanStore,
    ag: AlbumGroup,
    prefix: string,
    listing: Map<string, Listed>,
    first: (ProbedFile & { outcome: { ok: true; result: ProbeResult } }) | undefined,
    warn: (m: string) => void,
  ) {
    const cs = this.coverSettings();
    const coverKey = ag.coverRel ? prefix + ag.coverRel : null;
    if (coverKey && listing.has(coverKey)) {
      try {
        const bytes = await store.getBytes(coverKey, SIDECAR_MAX_BYTES);
        if (bytes) {
          const r = await buildCover(
            cs,
            { kind: "bytes", bytes, extension: extensionOf(coverKey) || ".jpg" },
            warn,
          );
          if (r) return r;
        }
      } catch (err) {
        warn(`${coverKey}: ${msg(err)}`);
      }
    }
    const idx = first?.outcome.result.attachedPicStream;
    if (first && idx !== null && idx !== undefined) {
      try {
        const input = await probeInputFor(store, first.key, this.d.settings.probeUrlTtlSec ?? 900);
        try {
          return await buildCover(cs, { kind: "url", url: input.url, streamIndex: idx }, warn);
        } finally {
          input.release();
        }
      } catch (err) {
        warn(`${first.key}: cover: ${msg(err)}`);
      }
    }
    return null;
  }

  // --- missing, purge, cleanup -----------------------------------------------------------------------

  private markMissingAndPurge(
    libraryId: string,
    audio: Map<string, Listed>,
    missing: FileRow[],
    listing: Map<string, Listed>,
    fullScope: string[] | null,
    scopeArtists: Set<string> | null,
    onHeld?: (held: number) => void,
  ): number {
    const { db, now } = this.d;
    const t = now();
    return immediate(db, (tx) => {
      let newlyMarked = 0;
      for (const part of chunks(missing.map((r) => r.id))) {
        newlyMarked += tx
          .update(files)
          .set({ missingSince: t })
          .where(and(inArray(files.id, part), isNull(files.missingSince)))
          .run().changes;
      }
      // A run that marks a big share of the library missing keeps those files until an admin decides.
      const held = holdIfLarge(tx, libraryId, newlyMarked, t, this.d.settings.purgeHold);
      if (held > 0) {
        this.d.logger.error(
          { libraryId, held },
          "scan marked a large share of the library missing; purge held until an admin releases or cancels it",
        );
        this.d.metrics.scanPurgeHeld?.inc();
        onHeld?.(held);
      }
      const heldBatches = heldStamps(tx, libraryId);
      const back = tx
        .select({ id: files.id, key: files.key })
        .from(files)
        .where(
          and(
            eq(files.libraryId, libraryId),
            isNotNull(files.missingSince),
            scopeSql(files.key, fullScope),
          ),
        )
        .all()
        .filter((r) => audio.has(r.key))
        .map((r) => r.id);
      for (const part of chunks(back)) {
        tx.update(files).set({ missingSince: null }).where(inArray(files.id, part)).run();
      }
      // Purge files missing past the grace period; their tracks go with them (cascade). Playlist
      // entries have no foreign key and stay.
      const cutoff = t - this.d.settings.missingGraceMs;
      const old = tx
        .select({ id: files.id })
        .from(files)
        .where(
          and(
            eq(files.libraryId, libraryId),
            isNotNull(files.missingSince),
            scopeSql(files.key, fullScope),
            sql`${files.missingSince} < ${cutoff}`,
            notHeld(heldBatches),
          ),
        )
        .all()
        .map((r) => r.id);
      let purged = 0;
      for (const part of chunks(old)) {
        purged += tx.delete(files).where(inArray(files.id, part)).run().changes;
      }
      reconcileGuestFolds(tx, libraryId);
      this.cleanup(tx, libraryId, fullScope, scopeArtists);
      // The listing was complete and not refused: the ledger follows it (same transaction).
      reconcileLedger(tx, libraryId, listing, fullScope, t);
      return purged;
    });
  }

  /**
   * Albums with no tracks, artists nobody references, and the search rows of what is gone. A scoped
   * scan only drops albums inside the scope and artists the scope's albums referenced before it.
   */
  private cleanup(
    tx: Tx,
    libraryId: string,
    fullScope: string[] | null,
    scopeArtists: Set<string> | null,
  ): void {
    tx.run(
      sql`DELETE FROM items WHERE library_id = ${libraryId} AND kind = 'album' AND ${scopeSql(sql.raw("source_key"), fullScope)} AND NOT EXISTS (SELECT 1 FROM tracks t WHERE t.album_item_id = items.id OR t.origin_item_id = items.id)`,
    );
    const orphanArtists = sql`NOT EXISTS (SELECT 1 FROM albums a WHERE a.album_artist_id = artists.id) AND NOT EXISTS (SELECT 1 FROM track_artists ta WHERE ta.artist_id = artists.id)`;
    if (scopeArtists === null) {
      tx.run(sql`DELETE FROM artists WHERE library_id = ${libraryId} AND ${orphanArtists}`);
    } else {
      for (const part of chunks([...scopeArtists])) {
        tx.run(
          sql`DELETE FROM artists WHERE library_id = ${libraryId} AND id IN (${sql.join(
            part.map((i) => sql`${i}`),
            sql`, `,
          )}) AND ${orphanArtists}`,
        );
      }
    }
    tx.run(
      sql`DELETE FROM genres WHERE library_id = ${libraryId} AND NOT EXISTS (SELECT 1 FROM track_genres tg WHERE tg.genre_id = genres.id)`,
    );
    tx.run(
      sql`DELETE FROM music_search WHERE library_id = ${libraryId} AND ((entity_type = 'album' AND entity_id NOT IN (SELECT item_id FROM albums)) OR (entity_type = 'track' AND entity_id NOT IN (SELECT id FROM tracks)) OR (entity_type = 'artist' AND entity_id NOT IN (SELECT id FROM artists)))`,
    );
  }
}
