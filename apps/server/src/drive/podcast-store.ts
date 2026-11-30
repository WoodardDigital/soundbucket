/**
 * Preserved podcast copies in the library owner's Google Drive (DRIVE-PODCASTS-SPEC P2/P3).
 *
 * - Writes use the credential of the library row, checked to be the owner's (rule 4), and go through
 *   `DriveWriter` and its guard. A show gets one sub-folder under the library root; episode files are
 *   resumable uploads into it. Everything created carries `appProperties {sb_podcast: "1",
 *   sb_library: <libraryId>}` and is recorded in `drive_nodes` at once (a podcast library is never
 *   synced from Drive, so its node rows are exactly what SoundBucket wrote).
 * - Removal is a move to Drive's bin, never a permanent delete, and only for a file id recorded for
 *   this library whose `appProperties` still say it is this library's copy (re-read with `files.get`
 *   just before). Anything else is refused and logged as `drive_podcast_trash_refused`.
 * - Nothing here logs a file name, a key, a token or a session URI.
 */
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { and, asc, eq, ne } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { driveNodes, type Library } from "../db/schema.js";
import type { Auth } from "../google/client.js";
import { type DriveFile, escapeQ } from "../google/drive.js";
import { GoogleError } from "../google/errors.js";
import type { Logger } from "../lib/logger.js";
import {
  type DrivePodcastStoreLike,
  PodcastStorageFullError,
  PodcastStoreUnavailableError,
  PodcastTrashRefusedError,
} from "../podcasts/store.js";
import { CredentialUnavailableError } from "./credentials.js";
import type { DriveService } from "./index.js";
import { parseLibraryConfig } from "./lib-config.js";
import type { DriveRuntime } from "./runtime.js";
import { FOLDER_MIME, type NodeRow } from "./tree.js";
import { DriveWriteRefusedError, type DriveWriter } from "./write-guard.js";

/** Default resumable chunk: a multiple of 256 KiB, as Google requires for non-final chunks. */
const DEFAULT_CHUNK = 16 * 1024 * 1024;
const ALIGN = 256 * 1024;
/** Re-sends of one chunk after a dropped connection (each asks Google what it holds first). */
const MAX_CHUNK_RETRIES = 3;

export const PODCAST_MARK = "sb_podcast";
export const PODCAST_LIBRARY_MARK = "sb_library";

type Reader = Pick<Db, "select">;

const toNode = (r: typeof driveNodes.$inferSelect): NodeRow => ({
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

/**
 * The recorded node of `<show>/<file>` (library-relative) in a podcast library, straight from
 * `drive_nodes`: the show folder directly under the root, the file directly in it. Oldest first when
 * Drive holds duplicates. Null when either is not recorded.
 */
export function podcastNodeAt(
  db: Reader,
  libraryId: string,
  rootId: string,
  rel: string,
): NodeRow | null {
  const parts = rel.split("/");
  if (parts.length !== 2 || parts.some((p) => p === "" || p === "." || p === "..")) return null;
  const [show, file] = parts as [string, string];
  const folder = showFolderNode(db, libraryId, rootId, show);
  if (!folder) return null;
  const r = db
    .select()
    .from(driveNodes)
    .where(
      and(
        eq(driveNodes.libraryId, libraryId),
        eq(driveNodes.parentId, folder.fileId),
        eq(driveNodes.name, file),
        eq(driveNodes.trashed, false),
        ne(driveNodes.mime, FOLDER_MIME),
      ),
    )
    .orderBy(asc(driveNodes.created), asc(driveNodes.fileId))
    .get();
  return r ? toNode(r) : null;
}

function showFolderNode(
  db: Reader,
  libraryId: string,
  rootId: string,
  show: string,
): NodeRow | null {
  const r = db
    .select()
    .from(driveNodes)
    .where(
      and(
        eq(driveNodes.libraryId, libraryId),
        eq(driveNodes.parentId, rootId),
        eq(driveNodes.name, show),
        eq(driveNodes.mime, FOLDER_MIME),
        eq(driveNodes.trashed, false),
      ),
    )
    .orderBy(asc(driveNodes.created), asc(driveNodes.fileId))
    .get();
  return r ? toNode(r) : null;
}

export interface DrivePodcastsDeps {
  db: Db;
  drive: DriveService;
  runtime: () => DriveRuntime;
  writer: DriveWriter;
  logger: Logger;
  now: () => number;
  /** Resumable chunk size (rounded down to 256 KiB). Tests use small chunks. */
  chunkBytes?: number;
}

interface Ctx {
  lib: Library;
  auth: Auth;
  rootId: string;
  driveId: string | null;
}

export function createDrivePodcasts(d: DrivePodcastsDeps) {
  const { db } = d;
  const config = d.drive.config;
  const api = d.drive.api;
  const rt = () => d.runtime();
  const chunk = Math.max(ALIGN, Math.floor((d.chunkBytes ?? DEFAULT_CHUNK) / ALIGN) * ALIGN);
  const stores = new Map<string, DrivePodcastStore>();

  /** The library row when it is a Drive podcast library. */
  const row = (libraryId: string): Library | null => {
    const lib = rt().libraryRow(libraryId);
    return lib && lib.kind === "podcast" ? lib : null;
  };

  /** Connected owner credential and the library's root, or `PodcastStoreUnavailableError`. */
  function ctx(libraryId: string): Ctx {
    const lib = row(libraryId);
    if (!lib) throw new PodcastStoreUnavailableError("not_a_drive_podcast_library");
    if (!config.enabled) throw new PodcastStoreUnavailableError("drive_disabled");
    let credentialId: string;
    try {
      // Rule 4: the credential named on the row, and it must be the owner's.
      const cred = d.drive.credentials.forOwner(lib.credentialId, lib.ownerUserId);
      if (cred.status !== "connected") throw new CredentialUnavailableError("needs_reconnect");
      credentialId = cred.id;
    } catch {
      throw new PodcastStoreUnavailableError("needs_reconnect");
    }
    const cfg = parseLibraryConfig(lib.storageConfigJson);
    return { lib, auth: { credentialId }, rootId: cfg.rootId, driveId: cfg.driveId };
  }

  /** Why writes are impossible right now, or null. */
  function blocked(libraryId: string): string | null {
    const lib = row(libraryId);
    if (!lib) return "not_a_drive_podcast_library";
    if (!config.enabled) return "drive_disabled";
    if (config.readOnly) return "drive_read_only";
    try {
      const cfg = parseLibraryConfig(lib.storageConfigJson);
      const cred = d.drive.credentials.forOwner(lib.credentialId, lib.ownerUserId);
      if (cred.status !== "connected") return "needs_reconnect";
      if (cred.scopeLevel === "read") return "read_scope";
      if (!cfg.writable) return cfg.writeBlockedReason ?? "folder_read_only";
    } catch {
      return "needs_reconnect";
    }
    return null;
  }

  /** Google and guard failures as the podcast store's errors (the preserve worker's vocabulary). */
  function mapError(e: unknown): unknown {
    if (e instanceof PodcastStoreUnavailableError || e instanceof PodcastStorageFullError) return e;
    if (e instanceof CredentialUnavailableError) {
      return new PodcastStoreUnavailableError("needs_reconnect");
    }
    if (e instanceof DriveWriteRefusedError && config.readOnly) {
      return new PodcastStoreUnavailableError("drive_read_only");
    }
    if (e instanceof GoogleError) {
      if (e.kind === "drive_full") return new PodcastStorageFullError();
      if (e.kind === "grant_revoked" || e.kind === "client_invalid") {
        return new PodcastStoreUnavailableError("needs_reconnect");
      }
    }
    return e;
  }

  const relOf = (lib: Library, key: string): { show: string; file: string } => {
    if (!key.startsWith(lib.prefix)) throw new Error("unsafe key");
    const parts = key.slice(lib.prefix.length).split("/");
    if (parts.length !== 2 || parts.some((p) => p === "" || p === "." || p === "..")) {
      throw new Error("unsafe key");
    }
    return { show: parts[0] as string, file: parts[1] as string };
  };

  const folderNode = (f: DriveFile, parentId: string, name: string): NodeRow => ({
    fileId: f.id,
    parentId,
    name,
    mime: FOLDER_MIME,
    size: null,
    md5: null,
    modified: d.now(),
    created: f.createdTime ? Date.parse(f.createdTime) : d.now(),
    trashed: false,
  });

  /** In-flight show-folder lookups, per library and show: concurrent preserves share one folder. */
  const folderRuns = new Map<string, Promise<string>>();

  /**
   * The show folder under the library root: the recorded one, else one this library created before
   * (marked, found by its marks), else a new one. Recorded in `drive_nodes` either way. Calls for the
   * same show run one after another, so two episodes preserved at once never make two folders.
   */
  function showFolder(c: Ctx, show: string, fresh = false): Promise<string> {
    const k = `${c.lib.id}/${show}`; // a show name never holds "/"
    const prev = folderRuns.get(k);
    const run = (prev ? prev.catch(() => undefined) : Promise.resolve()).then(() =>
      findOrMakeShowFolder(c, show, fresh),
    );
    folderRuns.set(k, run);
    const done = () => {
      if (folderRuns.get(k) === run) folderRuns.delete(k);
    };
    run.then(done, done);
    return run;
  }

  async function findOrMakeShowFolder(c: Ctx, show: string, fresh: boolean): Promise<string> {
    const libraryId = c.lib.id;
    if (!fresh) {
      const known = showFolderNode(db, libraryId, c.rootId, show);
      if (known) return known.fileId;
    }
    const q =
      `'${escapeQ(c.rootId)}' in parents and trashed=false and mimeType='${FOLDER_MIME}' ` +
      `and name='${escapeQ(show)}' and appProperties has { key='${PODCAST_LIBRARY_MARK}' and value='${escapeQ(libraryId)}' }`;
    const found = await api.listFiles(c.auth, {
      q,
      fields: "id,name,createdTime,appProperties",
      pageSize: 10,
      driveId: c.driveId ?? undefined,
    });
    const ours = found.files
      .filter((f) => f.appProperties?.[PODCAST_MARK] === "1")
      .sort(
        (a, b) =>
          (a.createdTime ?? "").localeCompare(b.createdTime ?? "") || a.id.localeCompare(b.id),
      )[0];
    const folder =
      ours ??
      (await d.writer.createFolder(c.auth, libraryId, {
        parentId: c.rootId,
        name: show,
        appProperties: { [PODCAST_MARK]: "1", [PODCAST_LIBRARY_MARK]: libraryId },
      }));
    rt().sync.upsertNodes(libraryId, [folderNode(folder, c.rootId, show)]);
    return folder.id;
  }

  /** Send the whole local file through one resumable session, in aligned chunks, resuming on drops. */
  async function sendFile(
    c: Ctx,
    sessionUri: string,
    path: string,
    size: number,
  ): Promise<DriveFile> {
    const libraryId = c.lib.id;
    let offset = 0;
    let retries = 0;
    for (;;) {
      const end = Math.min(offset + chunk, size) - 1;
      try {
        const p = await d.writer.putChunk(c.auth, libraryId, sessionUri, {
          start: offset,
          end,
          total: size,
          body: createReadStream(path, { start: offset, end }),
        });
        if (p.done) return p.file;
        if (p.received <= offset) throw new GoogleError("transient", "no_progress");
        offset = p.received;
        retries = 0;
      } catch (e) {
        const mapped = mapError(e);
        if (mapped !== e) throw mapped;
        if (e instanceof GoogleError && e.kind === "not_found") throw e; // session gone
        if (++retries > MAX_CHUNK_RETRIES) throw e;
        // The connection dropped mid-chunk: ask what Google committed, carry on from there.
        const s = await d.writer.uploadStatus(c.auth, libraryId, sessionUri, size);
        if (s.done) return s.file;
        offset = s.received;
      }
    }
  }

  class DrivePodcastStore implements DrivePodcastStoreLike {
    readonly kind = "gdrive" as const;

    constructor(readonly libraryId: string) {}

    get readOnly(): boolean {
      return blocked(this.libraryId) !== null;
    }

    /** Playback of a recorded copy goes through the server's Drive reader: needs a connected owner. */
    canStream(): boolean {
      try {
        ctx(this.libraryId);
        return true;
      } catch {
        return false;
      }
    }

    private nodeFor(key: string): { lib: Library; node: NodeRow | null } {
      const lib = row(this.libraryId);
      if (!lib) throw new PodcastStoreUnavailableError("not_a_drive_podcast_library");
      const cfg = parseLibraryConfig(lib.storageConfigJson);
      const { show, file } = relOf(lib, key);
      return { lib, node: podcastNodeAt(db, lib.id, cfg.rootId, `${show}/${file}`) };
    }

    /** The recorded node of the key (no Google call): what this library wrote and still knows. */
    async head(key: string) {
      const { node } = this.nodeFor(key);
      if (!node) return null;
      return {
        size: node.size ?? 0,
        ...(node.md5 ? { etag: node.md5 } : {}),
        ...(node.modified !== null ? { lastModified: new Date(node.modified) } : {}),
      };
    }

    async upload(key: string, file: string, opts: { contentType?: string } = {}): Promise<void> {
      const why = blocked(this.libraryId);
      if (why) throw new PodcastStoreUnavailableError(why);
      const c = ctx(this.libraryId);
      const { show, file: name } = relOf(c.lib, key);
      const size = (await stat(file)).size;
      const mimeType = opts.contentType ?? "application/octet-stream";
      const marks = { [PODCAST_MARK]: "1", [PODCAST_LIBRARY_MARK]: c.lib.id };
      /** Set once Drive made the file: the only file this call may move to the bin on failure. */
      let createdId: string | null = null;
      try {
        let parentId = await showFolder(c, show);
        let uri: string;
        try {
          uri = await d.writer.startPodcastUpload(c.auth, c.lib.id, {
            name,
            parentId,
            mimeType,
            size,
            appProperties: marks,
          });
        } catch (e) {
          // The show folder was removed in Drive: forget it, find or make it again, once.
          if (!(e instanceof GoogleError && e.kind === "not_found")) throw e;
          rt().sync.removeNode(c.lib.id, parentId);
          parentId = await showFolder(c, show, true);
          uri = await d.writer.startPodcastUpload(c.auth, c.lib.id, {
            name,
            parentId,
            mimeType,
            size,
            appProperties: marks,
          });
        }
        const sent = await sendFile(c, uri, file, size);
        createdId = sent.id;
        const record = (f: DriveFile) =>
          rt().sync.upsertNodes(c.lib.id, [
            {
              fileId: sent.id,
              parentId,
              name,
              mime: f.mimeType ?? mimeType,
              size: f.size === undefined ? size : Number(f.size),
              md5: f.md5Checksum ?? null,
              modified: f.modifiedTime ? Date.parse(f.modifiedTime) : d.now(),
              created: f.createdTime ? Date.parse(f.createdTime) : d.now(),
              trashed: false,
            },
          ]);
        // Recorded at once: from here on it is this library's copy (and only this may be trashed).
        record(sent);
        // What Drive holds now (size, md5, parents, marks), read back rather than trusted from the reply.
        const made = await api.getFile(
          c.auth,
          sent.id,
          "id,name,size,md5Checksum,parents,trashed,mimeType,modifiedTime,createdTime,appProperties",
        );
        record(made);
        if (made.parents && !made.parents.includes(parentId)) {
          throw new GoogleError("bad_request", "unexpected_parent");
        }
        if (made.size !== undefined && Number(made.size) !== size) {
          throw new GoogleError("bad_request", "size_mismatch");
        }
        if (made.appProperties?.[PODCAST_MARK] !== "1") {
          throw new GoogleError("bad_request", "marks_missing");
        }
      } catch (e) {
        if (createdId !== null) {
          // A failed run removes only what it uploaded, by the same rule as retention.
          await trashOwn(c, createdId).catch((e2: unknown) =>
            d.logger.warn(
              { libraryId: c.lib.id, err: e2 instanceof Error ? e2.name : "error" },
              "drive podcast upload cleanup failed",
            ),
          );
        }
        throw mapError(e);
      }
    }

    /**
     * Move the recorded copy to Drive's bin. Only a file recorded for this library whose
     * `appProperties` (re-read now) mark it as this library's podcast copy; anything else is refused.
     * Nothing recorded, or already gone or trashed: nothing to do.
     */
    async delete(key: string): Promise<void> {
      const why = blocked(this.libraryId);
      if (why) throw new PodcastStoreUnavailableError(why);
      const c = ctx(this.libraryId);
      const { node } = this.nodeFor(key);
      if (!node) return;
      await trashOwn(c, node.fileId);
    }
  }

  /**
   * Trash one file id of a library: it must be recorded for the library (the guard checks the node
   * row) and Drive must say, now, that it is this library's podcast copy (`files.get` just before).
   */
  async function trashOwn(c: Ctx, fileId: string): Promise<void> {
    const refused = (): never => {
      d.logger.warn({ libraryId: c.lib.id }, "drive_podcast_trash_refused");
      throw new PodcastTrashRefusedError();
    };
    const node = rt().sync.node(c.lib.id, fileId);
    if (!node || node.mime === FOLDER_MIME || node.parentId === null) return refused();
    const showId = node.parentId;
    let f: DriveFile;
    try {
      f = await api.getFile(c.auth, fileId, "id,trashed,mimeType,parents,appProperties");
    } catch (e) {
      if (e instanceof GoogleError && e.kind === "not_found") {
        rt().sync.removeNode(c.lib.id, fileId);
        rt().cache.purgeFile(c.lib.id, fileId);
        return;
      }
      throw mapError(e);
    }
    const ours =
      f.id === fileId &&
      f.mimeType !== FOLDER_MIME &&
      f.appProperties?.[PODCAST_MARK] === "1" &&
      f.appProperties?.[PODCAST_LIBRARY_MARK] === c.lib.id &&
      // Still where SoundBucket put it: a copy the owner moved elsewhere in Drive (to keep it) is
      // no longer the library's to remove.
      (f.parents ?? []).includes(showId);
    if (!ours) refused();
    if (f.trashed !== true) {
      // ... and its show folder is still directly in the library's folder (not moved out to keep).
      let folder: DriveFile | null;
      try {
        folder = await api.getFile(c.auth, showId, "id,parents,trashed");
      } catch (e) {
        if (!(e instanceof GoogleError && e.kind === "not_found")) throw mapError(e);
        folder = null;
      }
      if (!folder || folder.trashed === true || !(folder.parents ?? []).includes(c.rootId)) {
        refused();
      }
      try {
        await d.writer.trashPodcastCopy(c.auth, c.lib.id, fileId);
      } catch (e) {
        if (!(e instanceof GoogleError && e.kind === "not_found")) {
          if (e instanceof DriveWriteRefusedError && !config.readOnly) refused();
          throw mapError(e);
        }
      }
    }
    rt().sync.removeNode(c.lib.id, fileId);
    rt().cache.purgeFile(c.lib.id, fileId);
  }

  return {
    /** The store of a Drive podcast library (cached per id; every call re-reads the row). */
    storeFor(libraryId: string): DrivePodcastStore | null {
      if (!row(libraryId)) return null;
      let s = stores.get(libraryId);
      if (!s) {
        s = new DrivePodcastStore(libraryId);
        stores.set(libraryId, s);
      }
      return s;
    },
    /** Why writes are paused for a library (null: writable). */
    blocked,
  };
}

export type DrivePodcasts = ReturnType<typeof createDrivePodcasts>;
