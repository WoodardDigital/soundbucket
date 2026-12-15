/**
 * Keeping the Drive node cache current (PHASE6-SPEC 6a.7): a full listing, and an incremental run over
 * the changes feed with a persisted page token. The scanner never talks to Google; it lists keys from
 * the cache this file maintains. Nothing here is written to Drive.
 */
import { and, eq, sql } from "drizzle-orm";
import { type Db, immediate } from "../db/client.js";
import { driveNodes, driveSyncState } from "../db/schema.js";
import type { Auth } from "../google/client.js";
import { type DriveApi, type DriveFile, escapeQ } from "../google/drive.js";
import { GoogleError } from "../google/errors.js";
import type { DriveMetrics } from "../google/metrics.js";
import {
  DriveTree,
  isCacheable,
  isFolder,
  type NodeRow,
  STAGING_NAME,
  scopesBetween,
} from "./tree.js";

/** The refresh refused to run (too many files, ...). Nothing was changed. */
export class DriveSyncError extends Error {
  constructor(
    readonly code: "too_large",
    message: string,
  ) {
    super(message);
    this.name = "DriveSyncError";
  }
}

export interface SyncTarget {
  libraryId: string;
  credentialId: string;
  rootId: string;
  driveId: string | null;
}

export interface SyncDeps {
  db: Db;
  api: DriveApi;
  maxFiles: number;
  metrics?: Pick<DriveMetrics, "scans" | "changesApplied">;
  now: () => number;
}

const LIST_FIELDS = "id,name,mimeType,size,md5Checksum,modifiedTime,createdTime,parents";
const CHUNK = 200;

const ms = (v: string | undefined): number | null => {
  if (!v) return null;
  const t = Date.parse(v);
  return Number.isNaN(t) ? null : t;
};

function toRow(f: DriveFile, parentId: string | null): NodeRow {
  const size = f.size === undefined ? null : Number(f.size);
  return {
    fileId: f.id,
    parentId,
    name: f.name ?? "",
    mime: f.mimeType ?? "",
    size: size !== null && Number.isFinite(size) ? size : null,
    md5: f.md5Checksum ?? null,
    modified: ms(f.modifiedTime),
    created: ms(f.createdTime),
    trashed: f.trashed === true,
  };
}

export type RefreshResult =
  | { mode: "full"; scopes: "full" }
  | {
      mode: "incremental";
      scopes: string[] | "full";
      changes: number;
      /**
       * Library-relative keys of audio files the change feed explicitly removed (trashed, deleted or
       * moved outside the root, with every file under a removed folder), from the tree before the batch.
       */
      removedKeys?: string[];
    };

export function createDriveSync(d: SyncDeps) {
  const { db, api } = d;
  const trees = new Map<string, { root: string; tree: DriveTree }>();

  const loadRows = (libraryId: string): Map<string, NodeRow> => {
    const m = new Map<string, NodeRow>();
    for (const r of db.select().from(driveNodes).where(eq(driveNodes.libraryId, libraryId)).all()) {
      m.set(r.fileId, {
        fileId: r.fileId,
        parentId: r.parentId,
        name: r.name,
        mime: r.mime,
        size: r.size,
        md5: r.md5,
        modified: r.modified,
        created: r.created,
        trashed: r.trashed,
      });
    }
    return m;
  };

  function tree(libraryId: string, rootId: string): DriveTree {
    const hit = trees.get(libraryId);
    if (hit && hit.root === rootId) return hit.tree;
    const t = new DriveTree(rootId, loadRows(libraryId).values());
    trees.set(libraryId, { root: rootId, tree: t });
    return t;
  }

  const invalidate = (libraryId: string): void => void trees.delete(libraryId);

  const state = (libraryId: string) =>
    db.select().from(driveSyncState).where(eq(driveSyncState.libraryId, libraryId)).get();

  function writeRows(
    tx: Parameters<Parameters<typeof immediate>[1]>[0],
    libraryId: string,
    rows: Iterable<NodeRow>,
  ): void {
    const all = [...rows];
    for (let i = 0; i < all.length; i += CHUNK) {
      tx.insert(driveNodes)
        .values(all.slice(i, i + CHUNK).map((r) => ({ libraryId, ...r })))
        .onConflictDoUpdate({
          target: [driveNodes.libraryId, driveNodes.fileId],
          set: {
            parentId: sql`excluded.parent_id`,
            name: sql`excluded.name`,
            mime: sql`excluded.mime`,
            size: sql`excluded.size`,
            md5: sql`excluded.md5`,
            modified: sql`excluded.modified`,
            created: sql`excluded.created`,
            trashed: sql`excluded.trashed`,
          },
        })
        .run();
    }
  }

  function saveState(
    tx: Parameters<Parameters<typeof immediate>[1]>[0],
    libraryId: string,
    patch: { startPageToken: string; full: boolean },
  ): void {
    const t = d.now();
    tx.insert(driveSyncState)
      .values({
        libraryId,
        startPageToken: patch.startPageToken,
        lastChangesAt: t,
        lastFullAt: patch.full ? t : null,
        lastError: null,
      })
      .onConflictDoUpdate({
        target: driveSyncState.libraryId,
        set: {
          startPageToken: patch.startPageToken,
          lastChangesAt: t,
          lastError: null,
          ...(patch.full ? { lastFullAt: t } : {}),
        },
      })
      .run();
  }

  /** Full run: token first (so changes during the listing are not lost), walk, persist, replace. */
  async function fullRun(t: SyncTarget): Promise<void> {
    const auth: Auth = { credentialId: t.credentialId };
    try {
      const { startPageToken } = await api.startPageToken(auth, t.driveId ?? undefined);
      const rows = new Map<string, NodeRow>();
      const queue = [t.rootId];
      let indexable = 0;
      while (queue.length > 0) {
        const folder = queue.shift() as string;
        let pageToken: string | undefined;
        do {
          const page = await api.listFiles(auth, {
            q: `'${escapeQ(folder)}' in parents and trashed=false`,
            fields: LIST_FIELDS,
            pageToken,
            driveId: t.driveId ?? undefined,
          });
          for (const f of page.files) {
            if (f.id === t.rootId || rows.has(f.id)) continue;
            const row = toRow(f, folder);
            if (row.name === STAGING_NAME || !isCacheable(row)) continue;
            if (!isFolder(row)) {
              indexable++;
              if (indexable > d.maxFiles) {
                throw new DriveSyncError(
                  "too_large",
                  `this Drive folder has more than ${d.maxFiles} audio and image files`,
                );
              }
            }
            rows.set(f.id, row);
            if (isFolder(row)) queue.push(f.id);
          }
          pageToken = page.nextPageToken;
        } while (pageToken);
      }
      immediate(db, (tx) => {
        // Chunked so the IN list stays inside SQLite's variable limit.
        const stale = [...loadRows(t.libraryId).keys()].filter((id) => !rows.has(id));
        for (let i = 0; i < stale.length; i += CHUNK) {
          tx.delete(driveNodes)
            .where(
              and(
                eq(driveNodes.libraryId, t.libraryId),
                sql`${driveNodes.fileId} IN (${sql.join(
                  stale.slice(i, i + CHUNK).map((id) => sql`${id}`),
                  sql`, `,
                )})`,
              ),
            )
            .run();
        }
        writeRows(tx, t.libraryId, rows.values());
        saveState(tx, t.libraryId, { startPageToken, full: true });
      });
      invalidate(t.libraryId);
      d.metrics?.scans.inc({ mode: "full", result: "ok" });
    } catch (e) {
      d.metrics?.scans.inc({
        mode: "full",
        result: e instanceof DriveSyncError ? "refused" : "error",
      });
      db.insert(driveSyncState)
        .values({ libraryId: t.libraryId, lastError: errCode(e) })
        .onConflictDoUpdate({
          target: driveSyncState.libraryId,
          set: { lastError: errCode(e) },
        })
        .run();
      throw e;
    }
  }

  /** Incremental run over the changes feed. The page token moves only with the committed cache. */
  async function incrementalRun(t: SyncTarget): Promise<RefreshResult> {
    const st = state(t.libraryId);
    if (!st?.startPageToken) {
      await fullRun(t);
      return { mode: "full", scopes: "full" };
    }
    const auth: Auth = { credentialId: t.credentialId };
    const raw: { removed?: boolean; fileId?: string; file?: DriveFile }[] = [];
    let newToken: string | undefined;
    try {
      let token = st.startPageToken;
      for (;;) {
        const page = await api.changes(auth, { pageToken: token, driveId: t.driveId ?? undefined });
        raw.push(...(page.changes ?? []));
        if (page.newStartPageToken) {
          newToken = page.newStartPageToken;
          break;
        }
        if (!page.nextPageToken) throw new GoogleError("transient", "changes_feed_incomplete");
        token = page.nextPageToken;
      }
    } catch (e) {
      if (e instanceof GoogleError && e.kind === "token_invalid") {
        d.metrics?.scans.inc({ mode: "incremental", result: "fallback_full" });
        await fullRun(t);
        return { mode: "full", scopes: "full" };
      }
      d.metrics?.scans.inc({ mode: "incremental", result: "error" });
      throw e;
    }
    if (raw.length === 0) {
      db.update(driveSyncState)
        .set({ startPageToken: newToken, lastChangesAt: d.now(), lastError: null })
        .where(eq(driveSyncState.libraryId, t.libraryId))
        .run();
      d.metrics?.scans.inc({ mode: "incremental", result: "ok" });
      return { mode: "incremental", scopes: [], changes: 0 };
    }

    const rows = loadRows(t.libraryId);
    const before = new DriveTree(t.rootId, rows.values());
    const upserted = new Map<string, NodeRow>();
    const deleted = new Set<string>();
    let rootTouched = false;
    const negative = new Set<string>();
    /** Folders that entered scope in this batch: the feed does not report their existing children. */
    const newFolders = new Set<string>();

    const childrenOf = (id: string): string[] => {
      const out: string[] = [];
      for (const r of rows.values()) if (r.parentId === id) out.push(r.fileId);
      return out;
    };
    const dropWithDescendants = (id: string): void => {
      const stack = [id];
      while (stack.length > 0) {
        const cur = stack.pop() as string;
        if (!rows.has(cur)) continue;
        for (const c of childrenOf(cur)) stack.push(c);
        rows.delete(cur);
        upserted.delete(cur);
        deleted.add(cur);
      }
    };
    /** Does `parentId` reach the root through known folders, or folders resolved on the way (≤ 12 hops)? */
    const reaches = async (parentId: string | undefined): Promise<boolean> => {
      const resolved: NodeRow[] = [];
      let cur = parentId;
      const visited = new Set<string>();
      let hops = 0;
      while (cur) {
        if (cur === t.rootId) {
          for (const r of resolved) {
            if (!rows.has(r.fileId)) newFolders.add(r.fileId);
            rows.set(r.fileId, r);
            upserted.set(r.fileId, r);
          }
          return true;
        }
        if (visited.has(cur)) return false;
        visited.add(cur);
        const known = rows.get(cur);
        if (known) {
          cur = known.parentId ?? undefined;
          continue;
        }
        if (negative.has(cur) || ++hops > 12) {
          for (const id of visited) negative.add(id);
          return false;
        }
        let f: DriveFile;
        try {
          f = await api.getFile(
            auth,
            cur,
            "id,name,mimeType,parents,trashed,createdTime,modifiedTime",
          );
        } catch (e) {
          if (e instanceof GoogleError && (e.kind === "not_found" || e.kind === "unplayable")) {
            for (const id of visited) negative.add(id);
            return false;
          }
          throw e;
        }
        if (f.trashed === true || !isFolder(toRow(f, null))) {
          for (const id of visited) negative.add(id);
          return false;
        }
        const parent = f.parents?.[0] ?? null;
        resolved.push(toRow(f, parent));
        cur = parent ?? undefined;
      }
      for (const id of visited) negative.add(id);
      return false;
    };

    // Last change per id wins.
    const latest = new Map<string, (typeof raw)[number]>();
    for (const c of raw) {
      const id = c.fileId ?? c.file?.id;
      if (id) latest.set(id, c);
    }
    let changes = 0;
    for (const [id, c] of latest) {
      changes++;
      if (id === t.rootId) {
        rootTouched = true;
        continue;
      }
      const f = c.file;
      if (c.removed || !f || f.trashed === true) {
        if (rows.has(id)) {
          dropWithDescendants(id);
          d.metrics?.changesApplied.inc({ effect: "remove" });
        } else d.metrics?.changesApplied.inc({ effect: "ignored" });
        continue;
      }
      const probe = toRow(f, null);
      if (probe.name === STAGING_NAME || !isCacheable(probe)) {
        if (rows.has(id)) {
          dropWithDescendants(id);
          d.metrics?.changesApplied.inc({ effect: "remove" });
        } else d.metrics?.changesApplied.inc({ effect: "ignored" });
        continue;
      }
      let parent: string | null = null;
      for (const p of f.parents ?? []) {
        if (await reaches(p)) {
          parent = p;
          break;
        }
      }
      if (parent === null) {
        if (rows.has(id)) {
          dropWithDescendants(id);
          d.metrics?.changesApplied.inc({ effect: "remove" });
        } else d.metrics?.changesApplied.inc({ effect: "ignored" });
        continue;
      }
      const row = toRow(f, parent);
      // A change record omits nothing we store, but keep the earlier `created` if the feed lacks it.
      row.created ??= rows.get(id)?.created ?? null;
      if (isFolder(row) && !rows.has(id)) newFolders.add(id);
      rows.set(id, row);
      upserted.set(id, row);
      deleted.delete(id);
      d.metrics?.changesApplied.inc({ effect: "upsert" });
    }

    // A folder moved or copied into scope arrives as one change for the folder itself: list its
    // subtree (as the full run does) so it does not look empty until the weekly scan.
    const walked = new Set<string>();
    for (const start of newFolders) {
      if (walked.has(start) || !rows.has(start)) continue;
      const queue = [start];
      while (queue.length > 0) {
        const folder = queue.shift() as string;
        if (walked.has(folder)) continue;
        walked.add(folder);
        let pageToken: string | undefined;
        do {
          const page = await api.listFiles(auth, {
            q: `'${escapeQ(folder)}' in parents and trashed=false`,
            fields: LIST_FIELDS,
            pageToken,
            driveId: t.driveId ?? undefined,
          });
          for (const f of page.files) {
            if (f.id === t.rootId) continue;
            const row = toRow(f, folder);
            if (row.name === STAGING_NAME || !isCacheable(row)) continue;
            rows.set(f.id, row);
            upserted.set(f.id, row);
            deleted.delete(f.id);
            if (isFolder(row)) queue.push(f.id);
          }
          pageToken = page.nextPageToken;
        } while (pageToken);
      }
    }
    if (walked.size > 0) {
      let files = 0;
      for (const r of rows.values()) if (!isFolder(r)) files++;
      if (files > d.maxFiles) {
        throw new DriveSyncError(
          "too_large",
          `this Drive folder has more than ${d.maxFiles} audio and image files`,
        );
      }
    }

    const after = new DriveTree(t.rootId, rows.values());
    const scopes = rootTouched ? "full" : scopesBetween(before, after);
    const gone = [...deleted].filter((id) => !upserted.has(id));
    const goneSet = new Set(gone);
    const removedKeys: string[] = [];
    if (!rootTouched) {
      for (const [key, n] of before.files) if (goneSet.has(n.fileId)) removedKeys.push(key);
    }
    immediate(db, (tx) => {
      for (let i = 0; i < gone.length; i += CHUNK) {
        tx.delete(driveNodes)
          .where(
            and(
              eq(driveNodes.libraryId, t.libraryId),
              sql`${driveNodes.fileId} IN (${sql.join(
                gone.slice(i, i + CHUNK).map((id) => sql`${id}`),
                sql`, `,
              )})`,
            ),
          )
          .run();
      }
      writeRows(tx, t.libraryId, upserted.values());
      saveState(tx, t.libraryId, { startPageToken: newToken as string, full: false });
    });
    invalidate(t.libraryId);
    d.metrics?.scans.inc({ mode: "incremental", result: "ok" });
    return { mode: "incremental", scopes, changes, removedKeys };
  }

  /**
   * "Rescan" does one cheap listing of the root's immediate children so a just-added folder shows up
   * before the feed catches up. True when the cache is missing one of them (the caller runs a full refresh).
   */
  async function rootHasUnknownChildren(t: SyncTarget): Promise<boolean> {
    const auth: Auth = { credentialId: t.credentialId };
    const known = loadRows(t.libraryId);
    let pageToken: string | undefined;
    do {
      const page = await api.listFiles(auth, {
        q: `'${escapeQ(t.rootId)}' in parents and trashed=false`,
        fields: LIST_FIELDS,
        pageToken,
        driveId: t.driveId ?? undefined,
      });
      for (const f of page.files) {
        const row = toRow(f, t.rootId);
        if (row.name === STAGING_NAME || !isCacheable(row)) continue;
        const k = known.get(f.id);
        if (!k || k.parentId !== t.rootId || k.name !== row.name || k.md5 !== row.md5) return true;
      }
      pageToken = page.nextPageToken;
    } while (pageToken);
    return false;
  }

  // One run per library at a time: a poll and a manual or weekly scan must not interleave, or the
  // older page token could overwrite a newer one.
  const locks = new Map<string, Promise<unknown>>();
  function serialized<T>(libraryId: string, fn: () => Promise<T>): Promise<T> {
    const prev = locks.get(libraryId) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    locks.set(libraryId, tail);
    void tail.then(() => {
      if (locks.get(libraryId) === tail) locks.delete(libraryId);
    });
    return run;
  }
  const full = (t: SyncTarget): Promise<void> => serialized(t.libraryId, () => fullRun(t));
  const incremental = (t: SyncTarget): Promise<RefreshResult> =>
    serialized(t.libraryId, () => incrementalRun(t));

  return {
    tree,
    invalidate,
    full,
    incremental,
    rootHasUnknownChildren,
    state,
    /** Node row of a file id in a library, straight from the DB. */
    node(libraryId: string, fileId: string): NodeRow | undefined {
      const r = db
        .select()
        .from(driveNodes)
        .where(and(eq(driveNodes.libraryId, libraryId), eq(driveNodes.fileId, fileId)))
        .get();
      return r
        ? {
            fileId: r.fileId,
            parentId: r.parentId,
            name: r.name,
            mime: r.mime,
            size: r.size,
            md5: r.md5,
            modified: r.modified,
            created: r.created,
            trashed: r.trashed,
          }
        : undefined;
    },
    count(libraryId: string): number {
      return (
        db.get<{ n: number }>(
          sql`SELECT COUNT(*) AS n FROM drive_nodes WHERE library_id = ${libraryId}`,
        )?.n ?? 0
      );
    },
    /** Replace one node's size and md5 after playback saw the file change (revalidation). */
    updateContent(
      libraryId: string,
      fileId: string,
      p: { size: number | null; md5: string | null },
    ): void {
      db.update(driveNodes)
        .set({ size: p.size, md5: p.md5 })
        .where(and(eq(driveNodes.libraryId, libraryId), eq(driveNodes.fileId, fileId)))
        .run();
      invalidate(libraryId);
    },
    /**
     * Add or replace nodes SoundBucket itself just created (published uploads, new folders), so the
     * targeted scan that follows sees them without waiting for the changes feed. The feed later reports
     * the same rows, which is idempotent.
     */
    upsertNodes(libraryId: string, rows: NodeRow[]): void {
      if (rows.length === 0) return;
      immediate(db, (tx) => writeRows(tx, libraryId, rows));
      invalidate(libraryId);
    },
    removeNode(libraryId: string, fileId: string): void {
      db.delete(driveNodes)
        .where(and(eq(driveNodes.libraryId, libraryId), eq(driveNodes.fileId, fileId)))
        .run();
      invalidate(libraryId);
    },
  };
}

const errCode = (e: unknown): string =>
  e instanceof DriveSyncError ? e.code : e instanceof GoogleError ? e.kind : "error";

export type DriveSync = ReturnType<typeof createDriveSync>;
