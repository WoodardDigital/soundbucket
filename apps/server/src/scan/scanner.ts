import { createHash, randomUUID } from "node:crypto";
import { and, eq, inArray, isNotNull, isNull, type SQL, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.js";
import { immediate } from "../db/client.js";
import {
  art,
  bookFiles,
  books,
  chapters,
  files,
  itemPeople,
  itemSeries,
  items,
  type Library,
  people,
  series,
  uploadedObjects,
} from "../db/schema.js";
import { VISIBLE } from "../items/visibility.js";
import type { Logger } from "../lib/logger.js";
import { redactUrls } from "../lib/redact.js";
import type { Metrics } from "../metrics.js";
import { type StoreRegistry, singleStoreRegistry } from "../storage/registry.js";
import { type PresignCapable, probeInputFor, type Storage } from "../storage/storage.js";
import type { Audnexus } from "./audnexus.js";
import { fillFromAudnexus } from "./audnexus.js";
import { buildChapters } from "./chapters.js";
import { artFilesExist, buildCover, type CoverSettings, SIDECAR_MAX_BYTES } from "./covers.js";
import { type BookGroup, groupBooks, groupSermons, orderByTags } from "./group.js";
import {
  basename,
  classifyKey,
  extensionOf,
  mimeForKey,
  naturalCompare,
  normalizeEtag,
  stripExtension,
} from "./keys.js";
import { type ItemMetadata, mergeMetadata, numericTag, sortName } from "./metadata.js";
import { type ProbeOutcome, type ProbeResult, probeUrl } from "./probe.js";
import { heldStamps, holdIfLarge, notHeld, type PurgeHoldSettings } from "./purge-hold.js";
import { type LostItem, planRelinks } from "./relink.js";
import { decideSplit, namesLookLikeParts, type SplitDecision, splitGroup } from "./split.js";

export interface ScanCounts {
  listed: number;
  new: number;
  changed: number;
  unchanged: number;
  missing: number;
  purged: number;
  probed: number;
  probeFailed: number;
  relinked: number;
  /** Music files re-keyed after a rename or move (3a.4 step 6b). */
  filesRelinked?: number;
  items: number;
}

export const emptyCounts = (): ScanCounts => ({
  filesRelinked: 0,
  listed: 0,
  new: 0,
  changed: 0,
  unchanged: 0,
  missing: 0,
  purged: 0,
  probed: 0,
  probeFailed: 0,
  relinked: 0,
  items: 0,
});

export interface ScannerSettings {
  probeConcurrency: number;
  probeTimeoutMs: number;
  missingGraceMs: number;
  /** Large-purge hold thresholds (default 20% and 50 files). */
  purgeHold?: PurgeHoldSettings;
  ffprobePath: string;
  ffmpegPath: string;
  artDir: string;
  version: string;
  /** Presigned URL lifetime for probing and cover extraction. */
  probeUrlTtlSec?: number;
}

/** The library fields a scan needs (`bucket` absent = the media bucket). */
export type ScanLibrary = Pick<Library, "id" | "name" | "kind" | "prefix"> &
  Partial<Pick<Library, "bucket" | "ownerUserId" | "createdAt" | "updatedAt" | "storageType">>;

/** What a scan reads from a library's store; ffprobe input comes from `probeInput` (or a presign). */
export type ScannerStore = Pick<Storage, "list" | "getBytes"> &
  Partial<Pick<Storage, "probeInput">> &
  PresignCapable;
/** Any store a scan can read: an S3-like one that presigns, or one (Drive) that only has `probeInput`. */
export type ScanStore = ScannerStore | Pick<Storage, "list" | "getBytes" | "probeInput">;

export interface ScannerDeps {
  db: Db;
  /** One store for every library. Give this or `registry`. */
  store?: ScanStore;
  /** Phase 5: the store of each library's bucket (`registry.forLibrary(lib)`). Wins over `store`. */
  registry?: StoreRegistry<ScanStore>;
  settings: ScannerSettings;
  audnexus?: Audnexus | null;
  logger: Logger;
  metrics: Pick<Metrics, "probeDuration" | "scanFiles" | "scanRelinked"> &
    Partial<Pick<Metrics, "scanPurgeHeld">>;
  now: () => number;
  /** Replaceable in tests (spy). Default: presign the key, then ffprobe over the URL. */
  probeFile?: (key: string) => Promise<ProbeOutcome>;
}

export interface ScanOptions {
  runId: string;
  full: boolean;
  force: boolean;
  /**
   * Full keys the Drive change feed explicitly reported removed. They do not count toward the
   * missing-files guard (positive evidence, not a bad listing); they are still marked missing.
   */
  confirmedGone?: ReadonlySet<string>;
  /**
   * Targeted scan (5a.8): library-relative folder prefixes, each ending `/`, at most
   * `MAX_SCOPES`; anything else (empty, invalid, too many) means a full run.
   */
  scope?: string[];
}

export const MAX_SCOPES = 50;

/**
 * The effective scope: deduplicated, with prefixes covered by a shorter one dropped; `null` means
 * the whole library (no scope, an empty or invalid one, or more than `MAX_SCOPES` folders).
 */
export function normalizeScope(scope: readonly string[] | undefined | null): string[] | null {
  if (!scope || scope.length === 0) return null;
  for (const s of scope) {
    if (s.length < 2 || !s.endsWith("/") || s.startsWith("/") || s.includes("//")) return null;
  }
  const uniq = [...new Set(scope)].sort();
  const out: string[] = [];
  for (const s of uniq) if (!out.some((o) => s.startsWith(o))) out.push(s);
  return out.length > MAX_SCOPES ? null : out;
}

/** `col` starts with one of `prefixes` (always true for `null`). */
export function scopeSql(col: unknown, prefixes: string[] | null): SQL {
  if (!prefixes) return sql`1 = 1`;
  return sql`(${sql.join(
    prefixes.map((p) => sql`substr(${col}, 1, ${[...p].length}) = ${p}`),
    sql` OR `,
  )})`;
}

/**
 * `uploaded_objects` reconcile (5a.3) after a successful, non-refused listing, inside the
 * missing-marking transaction: present keys get their size refreshed and are revived, live rows
 * whose key is gone are marked deleted (`scan`). Only keys within `fullScope` are touched.
 */
export function reconcileLedger(
  tx: Tx,
  libraryId: string,
  listing: Map<string, Listed>,
  fullScope: string[] | null,
  t: number,
): void {
  const rows = tx
    .select()
    .from(uploadedObjects)
    .where(and(eq(uploadedObjects.libraryId, libraryId), scopeSql(uploadedObjects.key, fullScope)))
    .all();
  for (const r of rows) {
    const l = listing.get(r.key);
    if (l) {
      if (r.size !== l.size || r.deletedAt !== null) {
        tx.update(uploadedObjects)
          .set({ size: l.size, deletedAt: null, deletedReason: null })
          .where(eq(uploadedObjects.id, r.id))
          .run();
      }
    } else if (r.deletedAt === null) {
      tx.update(uploadedObjects)
        .set({ deletedAt: t, deletedReason: "scan" })
        .where(eq(uploadedObjects.id, r.id))
        .run();
    }
  }
}

export type ScanResult =
  | { ok: true; counts: ScanCounts }
  | { ok: false; error: string; counts: ScanCounts };

export const MAX_WARNINGS = 200;
export const RETRY_FAILED_AFTER_MS = 24 * 3_600_000;
/** The probe-failure guard needs at least this many probes in a run. */
export const PROBE_GUARD_MIN = 5;
const CHUNK = 400;

export const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));
export const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
export const chunks = <T>(a: T[], n = CHUNK): T[][] => {
  const out: T[][] = [];
  for (let i = 0; i < a.length; i += n) out.push(a.slice(i, i + n));
  return out;
};

export interface Listed {
  key: string;
  size: number;
  etag: string | null;
  lastModified: number | null;
}

type FileRow = typeof files.$inferSelect;
type ItemRow = typeof items.$inferSelect;

export class LibraryScanner {
  private readonly registry: StoreRegistry<ScanStore>;

  constructor(private readonly d: ScannerDeps) {
    const reg = d.registry ?? (d.store ? singleStoreRegistry(d.store) : undefined);
    if (!reg) throw new Error("LibraryScanner needs a store or a registry");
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
        const kind = classifyKey(rel);
        if (kind === "audio") {
          if (l.size === 0) warn(`${l.key}: zero-byte audio file skipped`);
          else audio.set(l.key, l);
        } else if (kind === "cover") coverRel.push(rel);
      }

      // --- 4. diff ------------------------------------------------------------------------------
      let state = this.loadState(lib.id, fullScope);
      let diff = this.diff(audio, state.filesByKey);

      // --- 5. group -----------------------------------------------------------------------------
      const probeCache = new Map<string, ProbeOutcome>();
      const groups = await this.resolveSplits(
        store,
        lib.prefix,
        (lib.kind === "sermon" ? groupSermons : groupBooks)(
          lib.prefix,
          [...audio.keys()].map((k) => k.slice(lib.prefix.length)),
          coverRel,
        ),
        state,
        diff,
        !!opts.full,
        counts,
        probeCache,
        warn,
      );
      for (const g of groups) for (const w of g.warnings) warn(w);

      // --- 6a. re-link renamed or moved books -----------------------------------------------------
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
            !state.itemBySource.has(g.sourceKey) &&
            g.audioKeys.every((k) => !state.filesByKey.has(k)),
        )
        .map((g) => ({
          sourceKey: g.sourceKey,
          files: g.audioKeys.map((k) => {
            const l = audio.get(k) as Listed;
            return { size: l.size, etag: l.etag };
          }),
        }));
      const plan =
        lost.length > 0 && newGroups.length > 0
          ? planRelinks({
              groups: newGroups,
              lost,
              now: now(),
              graceMs: this.d.settings.missingGraceMs,
            })
          : { relinks: [], ambiguous: [] };
      for (const a of plan.ambiguous) {
        warn(
          `relink ambiguous: ${a.sourceKey} matches ${a.lostItems} lost item(s) and ${a.newBooks} new book(s)`,
        );
        this.d.logger.info(
          { sourceKey: a.sourceKey, lostItems: a.lostItems, newBooks: a.newBooks },
          "relink ambiguous; creating a new item",
        );
      }

      // --- 10 (guard). evaluated before anything is written ---------------------------------------
      const relinkedItemIds = new Set(plan.relinks.map((r) => r.itemId));
      const relinkedFileIds = new Set<string>();
      for (const id of relinkedItemIds)
        for (const r of state.filesByItem.get(id) ?? []) relinkedFileIds.add(r.id);
      const missingNow = diff.missing.filter((r) => !relinkedFileIds.has(r.id));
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

      // --- execute re-links, then re-read the state ------------------------------------------------
      const reprobe = new Set<string>();
      for (const r of plan.relinks) {
        const g = groups.find((x) => x.sourceKey === r.sourceKey) as BookGroup;
        this.relink(r.itemId, g, audio, state.filesByItem.get(r.itemId) ?? []);
        for (const k of g.audioKeys) reprobe.add(k);
        counts.relinked++;
        this.d.metrics.scanRelinked.inc();
        this.d.logger.info(
          { itemId: r.itemId, to: r.sourceKey },
          "book re-linked after rename or move",
        );
      }
      if (plan.relinks.length > 0) {
        state = this.loadState(lib.id, fullScope);
        diff = this.diff(audio, state.filesByKey);
      }
      counts.new = diff.fresh.length;
      counts.changed = diff.changed.length;
      counts.unchanged = diff.unchanged;
      counts.missing = diff.missing.length;

      // --- 6/7/8/9. process books -----------------------------------------------------------------
      const todo: {
        group: BookGroup;
        fingerprint: string;
        item?: ItemRow;
        regenCoverOnly: boolean;
      }[] = [];
      const touch: { id: string; lastModified: number | null }[] = [];
      const now0 = now();
      for (const g of groups) {
        const item = state.itemBySource.get(g.sourceKey);
        const rows = g.audioKeys.map((k) => state.filesByKey.get(k));
        const cover = g.coverKey ? listing.get(g.coverKey) : undefined;
        const fingerprint = sha256(
          [
            ...g.audioKeys.map((k) => {
              const l = audio.get(k) as Listed;
              return `${k}|${l.etag ?? ""}|${l.size}`;
            }),
            ...(cover && g.coverKey ? [`${g.coverKey}|${cover.etag ?? ""}`] : []),
          ]
            .sort()
            .join("\n"),
        );
        // A book with a missing file stays as it is (hidden) until the file returns or is purged.
        // Its kind still follows the library, so an item converted by migration 0032 cannot keep the old kind.
        if (item && (state.filesByItem.get(item.id) ?? []).some((r) => !audio.has(r.key))) {
          const kind = lib.kind === "sermon" ? "sermon" : "book";
          if (item.kind !== kind) {
            this.d.db.update(items).set({ kind }).where(eq(items.id, item.id)).run();
          }
          continue;
        }

        const anyPending = rows.some((r) => r?.probeStatus === "pending");
        const retryFailed = rows.some(
          (r) =>
            r?.probeStatus === "failed" &&
            now0 - (r.probeAttemptedAt ?? 0) >= RETRY_FAILED_AFTER_MS,
        );
        const forced = opts.full || g.audioKeys.some((k) => reprobe.has(k));
        let needs: boolean;
        if (!item) {
          const allFailedRecently =
            rows.length > 0 &&
            rows.every(
              (r) =>
                r?.probeStatus === "failed" &&
                now0 - (r.probeAttemptedAt ?? 0) < RETRY_FAILED_AFTER_MS,
            );
          needs = forced || !allFailedRecently;
        } else {
          needs = forced || item.fingerprint !== fingerprint || anyPending || retryFailed;
        }
        if (needs) {
          todo.push({ group: g, fingerprint, item, regenCoverOnly: false });
          continue;
        }
        // Unchanged. Bring last_modified in step (it alone does not change a book).
        for (const r of rows) {
          const l = r ? audio.get(r.key) : undefined;
          if (r && l && l.lastModified !== r.lastModified)
            touch.push({ id: r.id, lastModified: l.lastModified });
        }
        if (item?.coverArtId) {
          const a = db
            .select({ hash: art.hash })
            .from(art)
            .where(eq(art.id, item.coverArtId))
            .get();
          if (a && !artFilesExist(this.d.settings.artDir, a.hash)) {
            todo.push({ group: g, fingerprint, item, regenCoverOnly: true });
          }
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
      await runPool(todo, this.d.settings.probeConcurrency, async (job) => {
        try {
          if (job.regenCoverOnly)
            await this.regenCover(store, job.group, job.item as ItemRow, listing, warn);
          else
            commits.push(
              await this.prepareBook(
                store,
                lib,
                job.group,
                job.fingerprint,
                audio,
                listing,
                state.filesByKey,
                counts,
                warn,
                fullScope,
                probeCache,
              ),
            );
        } catch (err) {
          warn(`${job.group.sourceKey}: ${msg(err)}`);
          this.d.logger.warn(
            { source: job.group.sourceKey, err: redactUrls(msg(err)) },
            "book failed",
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
      // One transaction per book; yield between them so requests are served during a long rewrite.
      for (const commit of commits) {
        await yieldTurn();
        assertOpen(this.d.db);
        try {
          commit();
        } catch (err) {
          warn(msg(err));
          this.d.logger.warn({ err: redactUrls(msg(err)) }, "book write failed");
        }
      }

      // --- 10. missing and purge ------------------------------------------------------------------
      counts.purged = this.markMissingAndPurge(
        lib.id,
        audio,
        diff.missing.filter((r) => !relinkedFileIds.has(r.id)),
        listing,
        fullScope,
        (n) => warn(`purge of ${n} missing files held: an admin must release or cancel the hold`),
      );
      counts.items = this.visibleCount(lib.id);

      const m = this.d.metrics.scanFiles;
      m.inc({ outcome: "new" }, counts.new);
      m.inc({ outcome: "changed" }, counts.changed);
      m.inc({ outcome: "unchanged" }, counts.unchanged);
      m.inc({ outcome: "missing" }, counts.missing);
      m.inc({ outcome: "probe_failed" }, counts.probeFailed);
      m.inc({ outcome: "purged" }, counts.purged);
      return { ok: true, counts, warnings };
    } catch (err) {
      return { ok: false, error: redactUrls(msg(err)), counts, warnings };
    }
  }

  // --- state --------------------------------------------------------------------------------------

  /** Files and items of the library; with a scope, only those whose key or source key is in it. */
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
      .where(and(eq(items.libraryId, libraryId), scopeSql(items.sourceKey, fullScope)))
      .all();
    const itemBySource = new Map(itemRows.map((r) => [r.sourceKey, r]));
    const filesByItem = new Map<string, FileRow[]>();
    const links = db
      .select({ itemId: bookFiles.itemId, fileId: bookFiles.fileId, idx: bookFiles.idx })
      .from(bookFiles)
      .innerJoin(items, eq(items.id, bookFiles.itemId))
      .where(and(eq(items.libraryId, libraryId), scopeSql(items.sourceKey, fullScope)))
      .orderBy(bookFiles.itemId, bookFiles.idx)
      .all();
    for (const l of links) {
      const f = filesById.get(l.fileId);
      if (!f) continue;
      const list = filesByItem.get(l.itemId);
      if (list) list.push(f);
      else filesByItem.set(l.itemId, [f]);
    }
    return { filesByKey, itemBySource, filesByItem };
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

  // --- split candidates ---------------------------------------------------------------------------

  /**
   * A folder of two or more `.m4b` files is one book or several, decided by tags (`split.ts`),
   * which needs a probe. Probe results are cached for the rest of the scan. A folder whose stored
   * layout is settled is not probed again: split (every file already its own book), or merged with
   * part-like file names and no changed file. A merged folder with other names is re-decided on
   * every scan, so a layout that predates this rule corrects itself; `full` re-decides all.
   */
  private async resolveSplits(
    store: ScanStore,
    prefix: string,
    groups: BookGroup[],
    state: ReturnType<LibraryScanner["loadState"]>,
    diff: ReturnType<LibraryScanner["diff"]>,
    full: boolean,
    counts: ScanCounts,
    cache: Map<string, ProbeOutcome>,
    warn: (m: string) => void,
  ): Promise<BookGroup[]> {
    const touched = new Set([...diff.fresh, ...diff.changed].map((l) => l.key));
    const out: BookGroup[] = [];
    for (const g of groups) {
      if (!g.splitCandidate) {
        out.push(g);
        continue;
      }
      const mergedItem = state.itemBySource.get(g.sourceKey);
      const mergedFiles = mergedItem ? (state.filesByItem.get(mergedItem.id) ?? []) : [];
      const isMerged =
        !!mergedItem && g.audioKeys.every((k) => mergedFiles.some((r) => r.key === k));
      const isSplit = g.audioKeys.every((k) => state.itemBySource.has(k));
      const prior: SplitDecision | null = isMerged ? "merge" : isSplit ? "split" : null;
      if (!full && !g.audioKeys.some((k) => touched.has(k))) {
        if (isSplit) {
          out.push(...splitGroup(prefix, g, new Map()));
          continue;
        }
        if (isMerged && namesLookLikeParts(g.audioKeys.map((k) => stripExtension(basename(k))))) {
          out.push(g);
          continue;
        }
      }
      const outcomes = await this.probeAll(store, g.audioKeys, counts, cache);
      for (const [i, k] of g.audioKeys.entries()) cache.set(k, outcomes[i] as ProbeOutcome);
      const tagsByKey = new Map<string, Record<string, string> | null>();
      g.audioKeys.forEach((k, i) => {
        const o = outcomes[i] as ProbeOutcome;
        tagsByKey.set(k, o.ok ? o.result.tags : null);
      });
      const decision = decideSplit(
        g.audioKeys.map((key) => ({ key, tags: tagsByKey.get(key) ?? null })),
        prior,
      );
      if (decision === "split") {
        const parts = splitGroup(prefix, g, tagsByKey);
        warn(`${g.sourceKey}: ${parts.length} separate .m4b books (different album tags)`);
        out.push(...parts);
      } else out.push(g);
    }
    out.sort((a, b) => naturalCompare(a.sourceKey, b.sourceKey));
    return out;
  }

  // --- re-link ------------------------------------------------------------------------------------

  private relink(
    itemId: string,
    group: BookGroup,
    audio: Map<string, Listed>,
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
      for (const key of group.audioKeys) {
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

  // --- one book -----------------------------------------------------------------------------------

  private async probeAll(
    store: ScanStore,
    keys: string[],
    counts: ScanCounts,
    cache?: Map<string, ProbeOutcome>,
  ): Promise<ProbeOutcome[]> {
    const out: ProbeOutcome[] = [];
    for (const k of keys) {
      const hit = cache?.get(k);
      if (hit) {
        // Already probed (and counted) earlier in this scan by `resolveSplits`.
        out.push(hit);
        continue;
      }
      let o: ProbeOutcome;
      try {
        o = await this.probe(store, k);
      } catch (err) {
        o = { ok: false, error: redactUrls(msg(err)).slice(-300) };
      }
      counts.probed++;
      if (!o.ok) counts.probeFailed++;
      out.push(o);
    }
    return out;
  }

  /** Probe (and build the cover for) one book; returns the write step, which touches the DB. */
  private async prepareBook(
    store: ScanStore,
    lib: ScanLibrary,
    group: BookGroup,
    fingerprint: string,
    audio: Map<string, Listed>,
    listing: Map<string, Listed>,
    filesByKey: Map<string, FileRow>,
    counts: ScanCounts,
    warn: (m: string) => void,
    fullScope: string[] | null,
    probeCache?: Map<string, ProbeOutcome>,
  ): Promise<() => void> {
    const t = this.d.now();
    const outcomes = await this.probeAll(store, group.audioKeys, counts, probeCache);
    const probed = group.audioKeys.map((key, i) => {
      let outcome = outcomes[i] as ProbeOutcome;
      // A file without a duration counts as failed for that file.
      if (outcome.ok && outcome.result.durationMs === null) {
        outcome = { ok: false, error: "no duration in probe result" };
        counts.probeFailed++;
      }
      return { key, outcome };
    });
    for (const p of probed) if (!p.outcome.ok) warn(`${p.key}: probe failed: ${p.outcome.error}`);

    const okFiles = probed.filter(
      (p): p is { key: string; outcome: { ok: true; result: ProbeResult } } => p.outcome.ok,
    );
    // A failed probe of an unchanged, previously good file is transient: keep the old data and
    // leave the book as it is; only the attempt and the error are recorded.
    const keptGood = probed.some(
      (p) => !p.outcome.ok && this.keepsPriorProbe(lib.id, p.key, audio.get(p.key) as Listed),
    );
    if (okFiles.length === 0 || keptGood) {
      if (keptGood) warn(`${group.sourceKey}: probe failed for a known-good file; book left as is`);
      // Otherwise nothing is playable: record the failures (so they are retried after 24 h) but
      // create no item.
      return () => {
        immediate(this.d.db, (tx) => {
          for (const p of probed)
            this.upsertFile(
              tx,
              lib.id,
              p.key,
              audio.get(p.key) as Listed,
              p.outcome,
              filesByKey,
              t,
            );
        });
      };
    }

    // Order: natural key order, or (disc, track) when every file has those tags.
    const tagged = probed.map((p) => ({
      ...p,
      disc: p.outcome.ok ? numericTag(p.outcome.result.tags.disc) : null,
      track: p.outcome.ok
        ? numericTag(p.outcome.result.tags.track ?? p.outcome.result.tags.tracknumber)
        : null,
    }));
    const ordered = orderByTags(tagged);
    let offset = 0;
    const layout = ordered.map((p, idx) => {
      const dur = p.outcome.ok ? (p.outcome.result.durationMs ?? 0) : 0;
      const row = { ...p, idx, offsetMs: offset, durationMs: dur };
      offset += dur;
      return row;
    });
    const totalMs = offset;
    const firstOk = layout.find(
      (l): l is typeof l & { outcome: { ok: true; result: ProbeResult } } => l.outcome.ok,
    );
    const firstTags = firstOk ? firstOk.outcome.result.tags : {};
    let meta: ItemMetadata = mergeMetadata(group, firstTags, group.audioKeys.length === 1);
    let source: "scan" | "audnexus" = "scan";
    if (this.d.audnexus && meta.asin && group.layout !== "sermon") {
      try {
        const filled = fillFromAudnexus(meta, await this.d.audnexus.lookup(meta.asin));
        if (filled) {
          meta = filled;
          source = "audnexus";
        }
      } catch (err) {
        warn(`${group.sourceKey}: audnexus: ${msg(err)}`);
      }
    }
    const chapterList = buildChapters(
      layout
        .filter((l) => l.outcome.ok)
        .map((l) => ({
          offsetMs: l.offsetMs,
          durationMs: l.durationMs,
          chapters: l.outcome.ok ? l.outcome.result.chapters : [],
          titleTag: l.outcome.ok ? (l.outcome.result.tags.title ?? null) : null,
          baseName: stripExtension(basename(l.key)),
        })),
      totalMs,
    );

    const coverResult = await this.makeCover(store, group, listing, firstOk, warn);

    return () => {
      const result = immediate(this.d.db, (tx) => {
        const existing = tx
          .select()
          .from(items)
          .where(and(eq(items.libraryId, lib.id), eq(items.sourceKey, group.sourceKey)))
          .get();
        const itemId = existing?.id ?? randomUUID();
        const fileIds = new Map<string, string>();
        for (const l of layout) {
          fileIds.set(
            l.key,
            this.upsertFile(
              tx,
              lib.id,
              l.key,
              audio.get(l.key) as Listed,
              l.outcome,
              filesByKey,
              t,
            ),
          );
        }
        // Files may have belonged to another item (regrouping): detach them first.
        const ids = [...fileIds.values()];
        tx.delete(bookFiles).where(inArray(bookFiles.fileId, ids)).run();
        tx.delete(bookFiles).where(eq(bookFiles.itemId, itemId)).run();

        let coverArtId: string | null = null;
        if (coverResult) {
          tx.insert(art)
            .values({
              id: randomUUID(),
              hash: coverResult.hash,
              source: coverResult.source,
              width: coverResult.width,
              height: coverResult.height,
              createdAt: t,
            })
            .onConflictDoNothing()
            .run();
          coverArtId =
            tx.select({ id: art.id }).from(art).where(eq(art.hash, coverResult.hash)).get()?.id ??
            null;
        }
        tx.insert(items)
          .values({
            id: itemId,
            libraryId: lib.id,
            kind: group.layout === "sermon" ? "sermon" : "book",
            sourceKey: group.sourceKey,
            title: meta.title,
            sortTitle: meta.sortTitle,
            coverArtId,
            durationMs: totalMs,
            fingerprint,
            addedAt: t,
            updatedAt: t,
            missingSince: null,
          })
          .onConflictDoUpdate({
            target: [items.libraryId, items.sourceKey],
            set: {
              kind: group.layout === "sermon" ? "sermon" : "book",
              title: meta.title,
              sortTitle: meta.sortTitle,
              coverArtId,
              durationMs: totalMs,
              fingerprint,
              updatedAt: t,
              missingSince: null,
            },
          })
          .run();
        const bookValues = {
          subtitle: meta.subtitle,
          description: meta.description,
          publishYear: meta.publishYear,
          preachedOn: meta.preachedOn,
          asin: meta.asin,
          isbn: meta.isbn,
          language: meta.language,
          metadataSource: source,
        };
        tx.insert(books)
          .values({ itemId, ...bookValues })
          .onConflictDoUpdate({ target: books.itemId, set: bookValues })
          .run();
        for (const l of layout) {
          tx.insert(bookFiles)
            .values({
              itemId,
              fileId: fileIds.get(l.key) as string,
              idx: l.idx,
              offsetMs: l.offsetMs,
            })
            .run();
        }
        tx.delete(chapters).where(eq(chapters.itemId, itemId)).run();
        chapterList.forEach((c, idx) => {
          tx.insert(chapters)
            .values({ itemId, idx, startMs: c.startMs, endMs: c.endMs, title: c.title })
            .run();
        });
        tx.delete(itemPeople).where(eq(itemPeople.itemId, itemId)).run();
        tx.delete(itemSeries).where(eq(itemSeries.itemId, itemId)).run();
        for (const [role, names] of [
          ["author", meta.authors],
          ["narrator", meta.narrators],
        ] as const) {
          names.forEach((name, idx) => {
            tx.insert(people)
              .values({ id: randomUUID(), name, sortName: sortName(name) })
              .onConflictDoNothing()
              .run();
            const person = tx
              .select({ id: people.id })
              .from(people)
              .where(eq(people.name, name))
              .get();
            if (person)
              tx.insert(itemPeople).values({ itemId, personId: person.id, role, idx }).run();
          });
        }
        if (meta.series) {
          tx.insert(series)
            .values({ id: randomUUID(), name: meta.series.name })
            .onConflictDoNothing()
            .run();
          const s = tx
            .select({ id: series.id })
            .from(series)
            .where(eq(series.name, meta.series.name))
            .get();
          if (s)
            tx.insert(itemSeries)
              .values({ itemId, seriesId: s.id, sequence: meta.series.sequence })
              .run();
        }
        tx.run(sql`DELETE FROM item_search WHERE item_id = ${itemId}`);
        tx.run(
          sql`INSERT INTO item_search (item_id, library_id, title, subtitle, authors, narrators, series) VALUES (${itemId}, ${lib.id}, ${meta.title}, ${meta.subtitle ?? ""}, ${meta.authors.join(" ")}, ${meta.narrators.join(" ")}, ${meta.series?.name ?? ""})`,
        );
        // Items emptied by regrouping disappear (progress and bookmarks have no foreign key).
        this.deleteEmptyItems(tx, lib.id, fullScope);
        return itemId;
      });
      this.d.logger.debug({ itemId: result, source: group.sourceKey }, "book written");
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

  private upsertFile(
    tx: Tx,
    libraryId: string,
    key: string,
    l: Listed,
    outcome: ProbeOutcome,
    filesByKey: Map<string, FileRow>,
    t: number,
  ): string {
    const existing = tx
      .select()
      .from(files)
      .where(and(eq(files.libraryId, libraryId), eq(files.key, key)))
      .get();
    const id = existing?.id ?? filesByKey.get(key)?.id ?? randomUUID();
    const probe = outcome.ok
      ? {
          durationMs: outcome.result.durationMs,
          codec: outcome.result.codec,
          bitrate: outcome.result.bitrate,
          sampleRate: outcome.result.sampleRate,
          channels: outcome.result.channels,
          probeStatus: outcome.result.durationMs === null ? ("failed" as const) : ("ok" as const),
          probeError: outcome.result.durationMs === null ? "no duration in probe result" : null,
          probedAt: t,
        }
      : existing &&
          existing.probeStatus === "ok" &&
          existing.etag === l.etag &&
          existing.size === l.size
        ? // Same bytes, transient failure: keep the good probe, record only the error.
          { probeError: outcome.error }
        : {
            probeStatus: "failed" as const,
            probeError: outcome.error,
          };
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

  private deleteEmptyItems(tx: Tx, libraryId: string, fullScope: string[] | null): void {
    const orphans = tx
      .select({ id: items.id })
      .from(items)
      .where(
        and(
          eq(items.libraryId, libraryId),
          scopeSql(items.sourceKey, fullScope),
          sql`NOT EXISTS (SELECT 1 FROM book_files b WHERE b.item_id = items.id)`,
        ),
      )
      .all()
      .map((r) => r.id);
    for (const part of chunks(orphans)) {
      tx.run(
        sql`DELETE FROM item_search WHERE item_id IN (${sql.join(
          part.map((i) => sql`${i}`),
          sql`, `,
        )})`,
      );
      tx.delete(items).where(inArray(items.id, part)).run();
    }
  }

  private async makeCover(
    store: ScanStore,
    group: BookGroup,
    listing: Map<string, Listed>,
    first: { key: string; outcome: { ok: true; result: ProbeResult } } | undefined,
    warn: (m: string) => void,
  ) {
    const cs = this.coverSettings();
    // A folder cover shared by split books is only a fallback behind each file's own cover.
    if (group.preferEmbeddedCover) {
      const embedded = await this.embeddedCover(store, cs, first, warn);
      if (embedded) return embedded;
    }
    if (group.coverKey && listing.has(group.coverKey)) {
      try {
        const bytes = await store.getBytes(group.coverKey, SIDECAR_MAX_BYTES);
        if (bytes) {
          const r = await buildCover(
            cs,
            { kind: "bytes", bytes, extension: extensionOf(group.coverKey) || ".jpg" },
            warn,
          );
          if (r) return r;
        }
      } catch (err) {
        warn(`${group.coverKey}: ${msg(err)}`);
      }
    }
    return group.preferEmbeddedCover ? null : this.embeddedCover(store, cs, first, warn);
  }

  private async embeddedCover(
    store: ScanStore,
    cs: CoverSettings,
    first: { key: string; outcome: { ok: true; result: ProbeResult } } | undefined,
    warn: (m: string) => void,
  ) {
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

  /** An unchanged book whose art file is gone: rebuild the cover only. */
  private async regenCover(
    store: ScanStore,
    group: BookGroup,
    item: ItemRow,
    listing: Map<string, Listed>,
    warn: (m: string) => void,
  ): Promise<void> {
    const first = group.audioKeys[0];
    if (!first) return;
    const probed = await this.probe(store, first).catch(() => null);
    const withPic = probed?.ok
      ? { key: first, outcome: probed as { ok: true; result: ProbeResult } }
      : undefined;
    const cover = await this.makeCover(store, group, listing, withPic, warn);
    if (!cover) return;
    immediate(this.d.db, (tx) => {
      tx.insert(art)
        .values({
          id: randomUUID(),
          hash: cover.hash,
          source: cover.source,
          width: cover.width,
          height: cover.height,
          createdAt: this.d.now(),
        })
        .onConflictDoNothing()
        .run();
      const a = tx.select({ id: art.id }).from(art).where(eq(art.hash, cover.hash)).get();
      if (a) tx.update(items).set({ coverArtId: a.id }).where(eq(items.id, item.id)).run();
    });
  }

  // --- missing and purge --------------------------------------------------------------------------

  private markMissingAndPurge(
    libraryId: string,
    audio: Map<string, Listed>,
    missing: FileRow[],
    listing: Map<string, Listed>,
    fullScope: string[] | null,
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
      // Files back in the listing clear their flag.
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
      // An item with any missing file is hidden; it comes back when every file is present.
      tx.run(
        sql`UPDATE items SET missing_since = ${t} WHERE library_id = ${libraryId} AND ${scopeSql(sql.raw("source_key"), fullScope)} AND missing_since IS NULL AND EXISTS (SELECT 1 FROM book_files bf JOIN files f ON f.id = bf.file_id WHERE bf.item_id = items.id AND f.missing_since IS NOT NULL)`,
      );
      tx.run(
        sql`UPDATE items SET missing_since = NULL WHERE library_id = ${libraryId} AND ${scopeSql(sql.raw("source_key"), fullScope)} AND missing_since IS NOT NULL AND NOT EXISTS (SELECT 1 FROM book_files bf JOIN files f ON f.id = bf.file_id WHERE bf.item_id = items.id AND f.missing_since IS NOT NULL) AND fingerprint <> ''`,
      );

      // Purge files missing for longer than the grace period.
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
        const affected = tx
          .selectDistinct({ id: bookFiles.itemId })
          .from(bookFiles)
          .where(inArray(bookFiles.fileId, part))
          .all()
          .map((r) => r.id);
        purged += tx.delete(files).where(inArray(files.id, part)).run().changes;
        // An item left with some files stays hidden until the next scan rebuilds it.
        for (const itemId of affected) {
          tx.update(items)
            .set({ fingerprint: "", missingSince: t })
            .where(eq(items.id, itemId))
            .run();
        }
      }
      if (purged > 0) this.deleteEmptyItems(tx, libraryId, fullScope);
      // The listing was complete and not refused: the ledger follows it (same transaction).
      reconcileLedger(tx, libraryId, listing, fullScope, t);
      return purged;
    });
  }

  private visibleCount(libraryId: string): number {
    const row = this.d.db.get<{ n: number }>(
      sql`SELECT count(*) AS n FROM items WHERE library_id = ${libraryId} AND ${VISIBLE}`,
    );
    return row?.n ?? 0;
  }
}

/** Run `fn` over `list` with at most `n` in flight. */
export async function runPool<T>(list: T[], n: number, fn: (x: T) => Promise<void>): Promise<void> {
  let i = 0;
  const worker = async () => {
    for (;;) {
      const idx = i++;
      if (idx >= list.length) return;
      await fn(list[idx] as T);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(n, list.length)) }, worker));
}

/** Let queued I/O and requests run before the next write transaction of a scan. */
export const yieldTurn = (): Promise<void> => new Promise((r) => setImmediate(r));

/**
 * Stop a scan's write phase once shutdown has closed the database (it can now close between two
 * folder transactions). Folders not yet written keep their old fingerprint, so the next scan
 * picks them up; the interrupted run is marked by `recoverInterrupted` at the next start.
 */
export function assertOpen(db: Db): void {
  if ((db as { $client?: { open?: boolean } }).$client?.open === false)
    throw new Error("database closed during the scan write phase");
}
