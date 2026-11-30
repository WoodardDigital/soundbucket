/**
 * Uploads into Drive (PHASE6-SPEC 6a.10): the Drive resumable backend behind Phase 5's session model.
 *
 * - Bytes are staged inside the user's own Drive, in `<library root>/.soundbucket-incoming/<uploadId>/`,
 *   and published by a metadata-only **move** into the placement the Phase 5 planner chose. No second
 *   copy, no extra quota, no 5 GiB copy ceiling.
 * - Parts of one file go strictly in order. A failed part is re-sent with its leading bytes skipped
 *   (Google commits in 256 KiB multiples, so the committed offset can fall inside the part), so nothing
 *   is ever spooled to disk or buffered.
 * - The resumable session URI is a bearer capability: sealed at rest, validated before use, never logged.
 * - Every write goes through `DriveWriter` and its guard. Removal is a move to Drive's bin, and only
 *   for files in the upload ledger or still in staging. There is no permanent delete anywhere.
 */
import { type Readable, Transform } from "node:stream";
import { and, eq, inArray, isNotNull } from "drizzle-orm";
import { driveAad, type Secrets } from "../auth/crypto.js";
import type { Db } from "../db/client.js";
import { type Library, libraries, uploadFiles, uploads } from "../db/schema.js";
import type { Auth } from "../google/client.js";
import { escapeQ } from "../google/drive.js";
import { GoogleError } from "../google/errors.js";
import type { DriveMetrics } from "../google/metrics.js";
import { HttpError } from "../http/errors.js";
import type { Logger } from "../lib/logger.js";
import { foldName } from "../uploads/paths.js";
import { CredentialUnavailableError } from "./credentials.js";
import type { DriveService } from "./index.js";
import { type DriveLibraryConfig, parseLibraryConfig } from "./lib-config.js";
import type { DriveRuntime } from "./runtime.js";
import { driveHttpError } from "./service.js";
import { extOf, FOLDER_MIME, type NodeRow, STAGING_NAME } from "./tree.js";
import { DriveWriteGuard, DriveWriteRefusedError, DriveWriter } from "./write-guard.js";

type FileRow = typeof uploadFiles.$inferSelect;

/** Why a Drive library cannot take uploads right now (`409 drive_write_unavailable`, `details.reason`). */
export type DriveUploadReason =
  | "drive_disabled"
  | "drive_read_only"
  | "drive_needs_reconnect"
  | "drive_read_scope"
  | "service_account_needs_shared_drive"
  | "folder_read_only"
  | "drive_storage_full"
  | "file_scope_no_root";

export const REASON_MESSAGES: Record<DriveUploadReason, string> = {
  drive_disabled: "Google Drive is turned off on this server.",
  drive_read_only: "Uploads to Google Drive are turned off on this server.",
  drive_needs_reconnect: "Reconnect Google Drive to upload.",
  drive_read_scope: "This Drive connection is read-only. Reconnect with 'Read and upload'.",
  service_account_needs_shared_drive:
    "A service account can only upload into a Google Workspace Shared Drive.",
  folder_read_only: "The connected Google account cannot add files to this folder.",
  drive_storage_full: "Your Google Drive storage is full.",
  file_scope_no_root: "The SoundBucket folder was removed from Drive. Reconnect to repair it.",
};

const STICKY_FULL_MS = 10 * 60_000;
const STICKY_SA_MS = 24 * 3_600_000;
const TERMINAL_GRACE_MS = 5 * 60_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const CHUNK_ALIGN = 256 * 1024;

const err = (status: number, code: string, message: string, extra: Record<string, unknown> = {}) =>
  new HttpError(status, code, message, {}, extra);

/** Drops the first `n` bytes of a stream (the part of a re-sent chunk Google already holds). */
export function skipBytes(n: number): Transform {
  let left = n;
  return new Transform({
    transform(chunk: Buffer, _enc, cb) {
      if (left <= 0) return cb(null, chunk);
      if (left >= chunk.length) {
        left -= chunk.length;
        return cb();
      }
      const out = chunk.subarray(left);
      left = 0;
      cb(null, out);
    },
  });
}

/** Which part a sequential upload expects next, given the bytes Drive holds. */
export function nextPartOf(receivedBytes: number, chunkBytes: number): number {
  return Math.floor(receivedBytes / chunkBytes) + 1;
}

export type Sequence = { kind: "duplicate" } | { kind: "next"; skip: number };

/** `n` below the next part is a re-send (answered without forwarding); above it is out of order. */
export function sequenceOf(receivedBytes: number, chunkBytes: number, n: number): Sequence {
  const next = nextPartOf(receivedBytes, chunkBytes);
  if (n < next) return { kind: "duplicate" };
  if (n > next) {
    throw err(409, "part_out_of_order", "Parts of a file go in order.", { nextPart: next });
  }
  return { kind: "next", skip: receivedBytes - (n - 1) * chunkBytes };
}

export interface DriveUploadsDeps {
  db: Db;
  drive: DriveService;
  runtime: () => DriveRuntime;
  secrets: Secrets;
  metrics: DriveMetrics;
  logger: Logger;
  now: () => number;
}

interface Ctx {
  cfg: DriveLibraryConfig;
  auth: Auth;
  credentialId: string;
  mode: string;
  ownerUserId: string;
  rootId: string;
}

export function createDriveUploads(d: DriveUploadsDeps) {
  const { db, metrics } = d;
  const config = d.drive.config;
  const api = d.drive.api;
  const rt = () => d.runtime();

  const guard = new DriveWriteGuard({
    db,
    metrics,
    readOnly: () => config.readOnly,
    scope: (libraryId) => {
      const lib = rt().libraryRow(libraryId);
      if (!lib) return null;
      const cfg = parseLibraryConfig(lib.storageConfigJson);
      const tree = rt().sync.tree(libraryId, cfg.rootId);
      return {
        rootId: cfg.rootId,
        inTree: (id) => id === cfg.rootId || tree.pathOf(id) !== undefined,
        kind: lib.kind,
        node: (id) => rt().sync.node(libraryId, id),
      };
    },
  });
  const writer = new DriveWriter(api, guard);

  /** `libraryId -> reason`: set by a write that failed in a way that will keep failing. */
  const sticky = new Map<string, { reason: DriveUploadReason; until: number }>();
  /** Staging folder ids found or created this run. */
  const stagingRoots = new Map<string, string>();
  const uploadFolders = new Map<string, string>();

  function ctx(lib: Library): Ctx {
    const cfg = parseLibraryConfig(lib.storageConfigJson);
    // Rule 4: the credential is resolved from the library row, and must be its owner's.
    const cred = d.drive.credentials.forOwner(lib.credentialId, lib.ownerUserId);
    if (cred.status !== "connected") throw new CredentialUnavailableError("needs_reconnect");
    return {
      cfg,
      auth: { credentialId: cred.id },
      credentialId: cred.id,
      mode: cred.mode,
      ownerUserId: cred.userId,
      rootId: cfg.rootId,
    };
  }

  function availability(lib: Library): { available: boolean; reason: DriveUploadReason | null } {
    const no = (reason: DriveUploadReason) => ({ available: false, reason });
    if (!config.enabled) return no("drive_disabled");
    if (config.readOnly) return no("drive_read_only");
    let cfg: DriveLibraryConfig;
    let scopeLevel: string;
    try {
      cfg = parseLibraryConfig(lib.storageConfigJson);
      const cred = d.drive.credentials.forOwner(lib.credentialId, lib.ownerUserId);
      if (cred.status !== "connected") return no("drive_needs_reconnect");
      scopeLevel = cred.scopeLevel;
    } catch {
      return no("drive_needs_reconnect");
    }
    if (scopeLevel === "read") return no("drive_read_scope");
    if (cfg.writeBlockedReason === "service_account_needs_shared_drive") {
      return no("service_account_needs_shared_drive");
    }
    if (cfg.writeBlockedReason === "folder_read_only") return no("folder_read_only");
    const s = sticky.get(lib.id);
    if (s && s.until > d.now()) return no(s.reason);
    return { available: true, reason: null };
  }

  /** Throws `409 drive_write_unavailable` with the reason when uploads are impossible. */
  function assertAvailable(lib: Library): void {
    const a = availability(lib);
    if (!a.available) {
      const reason = a.reason as DriveUploadReason;
      throw err(409, "drive_write_unavailable", REASON_MESSAGES[reason], { details: { reason } });
    }
  }

  /** Owner and server admins always; a grantee only with `can_upload` and the server opt-in. */
  function mayUpload(
    lib: Library,
    user: { id: string; isAdmin: boolean },
    grant: { canUpload: boolean } | null,
  ): boolean {
    if (user.isAdmin || lib.ownerUserId === user.id) return true;
    return config.allowSharedUploads && grant?.canUpload === true;
  }

  function mapError(e: unknown, lib: Library): unknown {
    if (e instanceof DriveWriteRefusedError) {
      return err(409, "drive_write_unavailable", REASON_MESSAGES.drive_read_only, {
        details: { reason: "drive_read_only" },
      });
    }
    if (e instanceof CredentialUnavailableError) return driveHttpError(e);
    if (!(e instanceof GoogleError)) return e;
    switch (e.kind) {
      case "drive_full": {
        const sa = ctxMode(lib) === "service_account";
        const reason: DriveUploadReason = sa
          ? "service_account_needs_shared_drive"
          : "drive_storage_full";
        sticky.set(lib.id, { reason, until: d.now() + (sa ? STICKY_SA_MS : STICKY_FULL_MS) });
        return err(409, "drive_write_unavailable", REASON_MESSAGES[reason], {
          details: { reason },
        });
      }
      case "transient":
      case "not_found":
      case "token_invalid":
      case "bad_request":
      case "unplayable":
        return new HttpError(
          502,
          "storage_error",
          "Google Drive could not take this part; retry it.",
          { "retry-after": "3" },
        );
      default:
        return driveHttpError(e);
    }
  }

  const ctxMode = (lib: Library): string => {
    try {
      return d.drive.credentials.forOwner(lib.credentialId, lib.ownerUserId).mode;
    } catch {
      return "";
    }
  };

  // --- folders -----------------------------------------------------------------------------------

  const folderNode = (id: string, parentId: string, name: string): NodeRow => ({
    fileId: id,
    parentId,
    name,
    mime: FOLDER_MIME,
    size: null,
    md5: null,
    modified: d.now(),
    created: d.now(),
    trashed: false,
  });

  /** Existing child folders of `parentId` named `name`, oldest first (deterministic when duplicated). */
  async function findFolders(c: Ctx, parentId: string, name: string, fold = false) {
    const base = `'${escapeQ(parentId)}' in parents and trashed=false and mimeType='${FOLDER_MIME}'`;
    let files: Awaited<ReturnType<typeof api.listFiles>>["files"] = [];
    if (fold) {
      // Placement (6a.10): "the same folder" is the folded name, and the existing spelling wins.
      const want = foldName(name);
      let pageToken: string | undefined;
      let pages = 0;
      do {
        const page = await api.listFiles(c.auth, {
          q: base,
          fields: "id,name,createdTime",
          pageSize: 1000,
          pageToken,
          driveId: c.cfg.driveId ?? undefined,
        });
        files.push(...page.files.filter((f) => foldName(f.name ?? "") === want));
        pageToken = page.nextPageToken;
      } while (pageToken && ++pages < 20);
    } else {
      files = (
        await api.listFiles(c.auth, {
          q: `${base} and name='${escapeQ(name)}'`,
          fields: "id,name,createdTime",
          pageSize: 10,
          driveId: c.cfg.driveId ?? undefined,
        })
      ).files;
    }
    return files.sort(
      (a, b) =>
        (a.createdTime ?? "").localeCompare(b.createdTime ?? "") || a.id.localeCompare(b.id),
    );
  }

  /** The folder, created only when absent. A re-list after create settles a race with another writer. */
  async function ensureFolder(
    c: Ctx,
    libraryId: string,
    parentId: string,
    name: string,
    appProperties?: Record<string, string>,
    fold = false,
  ): Promise<{ id: string; created: boolean }> {
    const found = await findFolders(c, parentId, name, fold);
    if (found[0]) return { id: found[0].id, created: false };
    const made = await writer.createFolder(c.auth, libraryId, { parentId, name, appProperties });
    const again = await findFolders(c, parentId, name, fold);
    return { id: again[0]?.id ?? made.id, created: true };
  }

  async function stagingRoot(lib: Library, c: Ctx, create: boolean): Promise<string | null> {
    const hit = stagingRoots.get(lib.id);
    if (hit) return hit;
    let id: string | null = null;
    if (create) {
      id = (await ensureFolder(c, lib.id, c.rootId, STAGING_NAME, { sb_staging: "1" })).id;
    } else {
      id = (await findFolders(c, c.rootId, STAGING_NAME))[0]?.id ?? null;
    }
    if (id) {
      stagingRoots.set(lib.id, id);
      guard.noteStaging(lib.id, id);
    }
    return id;
  }

  async function uploadFolder(
    lib: Library,
    c: Ctx,
    uploadId: string,
    create: boolean,
  ): Promise<string | null> {
    const key = `${lib.id}\u0000${uploadId}`;
    const hit = uploadFolders.get(key);
    if (hit) return hit;
    const root = await stagingRoot(lib, c, create);
    if (!root) return null;
    let id: string | null;
    if (create) id = (await ensureFolder(c, lib.id, root, uploadId, { sb_upload: uploadId })).id;
    else id = (await findFolders(c, root, uploadId))[0]?.id ?? null;
    if (id) {
      uploadFolders.set(key, id);
      guard.noteStaging(lib.id, id);
    }
    return id;
  }

  const dropFolderCaches = (lib: Library) => {
    stagingRoots.delete(lib.id);
    for (const k of uploadFolders.keys())
      if (k.startsWith(`${lib.id}\u0000`)) uploadFolders.delete(k);
  };

  // --- session URI (sealed) -----------------------------------------------------------------------

  const seal = (c: Ctx, file: FileRow, uri: string): string =>
    d.secrets.sealCredential(
      JSON.stringify({ u: uri, f: file.id }),
      driveAad(c.credentialId, c.ownerUserId, "session"),
    );

  /** The session URI of a file, or null when it cannot be opened (wrong key or row: treated as lost). */
  function openSession(c: Ctx, file: FileRow): string | null {
    if (!file.remoteSessionEnc) return null;
    try {
      const v = JSON.parse(
        d.secrets.openCredential(
          file.remoteSessionEnc,
          driveAad(c.credentialId, c.ownerUserId, "session"),
        ),
      ) as { u?: string; f?: string };
      return v.f === file.id && typeof v.u === "string" && api.isSessionUri(v.u) ? v.u : null;
    } catch {
      return null;
    }
  }

  const fileRow = (id: string): FileRow =>
    db.select().from(uploadFiles).where(eq(uploadFiles.id, id)).get() as FileRow;

  const setFile = (id: string, set: Partial<typeof uploadFiles.$inferInsert>) =>
    db
      .update(uploadFiles)
      .set({ ...set, updatedAt: d.now() })
      .where(eq(uploadFiles.id, id))
      .run();

  /** The session is gone (expired, or lost): forget it, trash anything staged, restart from part 1. */
  async function restart(lib: Library, c: Ctx | null, file: FileRow): Promise<never> {
    metrics.uploadParts.inc({ outcome: "restart" });
    setFile(file.id, {
      remoteSessionEnc: null,
      receivedBytes: 0,
      remoteId: null,
      status: "pending",
    });
    if (c && file.remoteId) await trashQuiet(lib, c, file.remoteId);
    throw err(409, "upload_restart", "The upload session expired; start this file again.", {
      nextPart: 1,
    });
  }

  async function trashQuiet(lib: Library, c: Ctx, id: string): Promise<void> {
    try {
      await writer.trash(c.auth, lib.id, id);
    } catch (e) {
      if (!(e instanceof GoogleError && e.kind === "not_found")) {
        d.logger.warn(
          { err: e instanceof Error ? e.message : String(e) },
          "drive staging cleanup failed",
        );
      }
    }
  }

  const isSessionGone = (e: unknown) =>
    e instanceof GoogleError && (e.kind === "not_found" || e.kind === "token_invalid");

  /** Ask Google how much arrived and record it. Returns the finished file when the upload completed. */
  async function refreshStatus(
    lib: Library,
    c: Ctx,
    file: FileRow,
  ): Promise<{ received: number; done: boolean }> {
    const uri = openSession(c, file);
    if (!uri) return restart(lib, c, file);
    try {
      const p = await writer.uploadStatus(c.auth, lib.id, uri, file.size);
      if (p.done) {
        setFile(file.id, { receivedBytes: file.size, remoteId: p.file.id });
        return { received: file.size, done: true };
      }
      setFile(file.id, { receivedBytes: p.received });
      return { received: p.received, done: false };
    } catch (e) {
      if (isSessionGone(e)) return restart(lib, c, file);
      throw e;
    }
  }

  // --- parts -------------------------------------------------------------------------------------

  /**
   * Forward one part. The caller holds the file's mutex and already checked the sequence. `source`
   * delivers the whole part (size-checked by the caller); the leading `skip` bytes are dropped.
   */
  async function sendPart(a: {
    lib: Library;
    uploadId: string;
    file: FileRow;
    chunkBytes: number;
    n: number;
    expected: number;
    source: Readable;
    abort: AbortController;
  }): Promise<void> {
    const { lib, file, n, expected } = a;
    let c: Ctx;
    try {
      c = ctx(lib);
    } catch (e) {
      throw mapError(e, lib);
    }
    const start = fileRow(file.id).receivedBytes;
    const skip = start - (n - 1) * a.chunkBytes;
    const end = (n - 1) * a.chunkBytes + expected - 1;
    let uri = openSession(c, fileRow(file.id));
    try {
      if (!uri) {
        const parent = (await uploadFolder(lib, c, a.uploadId, true)) as string;
        const open = async (p: string) =>
          writer.startUpload(c.auth, lib.id, {
            name: file.id,
            parentId: p,
            mimeType: file.contentType,
            size: file.size,
            appProperties: { sb_upload: a.uploadId, sb_file: file.id },
          });
        try {
          uri = await open(parent);
        } catch (e) {
          // The staging folder was removed under us (trashed in Drive): make it again, once.
          if (!(e instanceof GoogleError && e.kind === "not_found")) throw e;
          dropFolderCaches(lib);
          uri = await open((await uploadFolder(lib, c, a.uploadId, true)) as string);
        }
        setFile(file.id, {
          remoteSessionEnc: seal(c, file, uri),
          status: "uploading",
          receivedBytes: 0,
        });
      }
    } catch (e) {
      throw mapError(e, lib);
    }
    let body: Readable = a.source;
    if (skip > 0) {
      const skipper = skipBytes(skip);
      a.source.once("error", (e: Error) => skipper.destroy(e));
      body = a.source.pipe(skipper);
    }
    try {
      const p = await writer.putChunk(c.auth, lib.id, uri, {
        start,
        end,
        total: file.size,
        body,
        signal: a.abort.signal,
      });
      if (p.done) {
        setFile(file.id, { receivedBytes: file.size, remoteId: p.file.id, status: "uploading" });
        return;
      }
      setFile(file.id, { receivedBytes: p.received, status: "uploading" });
      if (p.received < end + 1) {
        metrics.uploadParts.inc({ outcome: "upstream_error" });
        throw new HttpError(
          502,
          "storage_error",
          "Google Drive stored less than was sent; retry this part.",
          { "retry-after": "1" },
        );
      }
    } catch (e) {
      if (e instanceof HttpError) throw e;
      // The stream is gone, so ask Google what it holds; the client re-sends from there.
      try {
        await refreshStatus(lib, c, fileRow(file.id));
      } catch (e2) {
        if (e2 instanceof HttpError) throw e2; // upload_restart
      }
      if (isSessionGone(e)) return restart(lib, c, fileRow(file.id));
      if (e instanceof GoogleError) metrics.uploadParts.inc({ outcome: "upstream_error" });
      throw mapError(e, lib);
    }
  }

  /** Status for `GET /api/uploads/:id` of a file in `uploading`; never throws. */
  async function statusOf(lib: Library, file: FileRow): Promise<number | null> {
    if (!file.remoteSessionEnc) return file.receivedBytes;
    try {
      const c = ctx(lib);
      return (await refreshStatus(lib, c, file)).received;
    } catch {
      return fileRow(file.id)?.receivedBytes ?? null;
    }
  }

  // --- complete ----------------------------------------------------------------------------------

  /** Is the whole file in Drive? Resolves the staged file's id when the last part's reply was lost. */
  async function finishFile(lib: Library, file: FileRow): Promise<boolean> {
    const c = ctx(lib);
    const cur = fileRow(file.id);
    if (cur.remoteId && cur.receivedBytes >= cur.size) return true;
    const uri = openSession(c, cur);
    if (uri) {
      try {
        const p = await writer.uploadStatus(c.auth, lib.id, uri, cur.size);
        if (p.done) {
          setFile(file.id, { receivedBytes: cur.size, remoteId: p.file.id });
          return true;
        }
        setFile(file.id, { receivedBytes: p.received });
      } catch (e) {
        if (!isSessionGone(e)) throw e;
      }
    }
    // The session may be gone because it finished: look for the staged file by its app property.
    const folder = await uploadFolder(lib, c, file.uploadId, false);
    if (!folder) return false;
    const found = await api.listFiles(c.auth, {
      q: `'${escapeQ(folder)}' in parents and trashed=false and name='${escapeQ(file.id)}'`,
      fields: "id,size,md5Checksum",
      pageSize: 5,
      driveId: c.cfg.driveId ?? undefined,
    });
    const hit = found.files[0];
    if (hit && Number(hit.size) === cur.size) {
      setFile(file.id, { receivedBytes: cur.size, remoteId: hit.id });
      return true;
    }
    return false;
  }

  /** Size, md5 and trash state of the staged file as Drive reports them now. */
  async function stat(lib: Library, file: FileRow) {
    const c = ctx(lib);
    const cur = fileRow(file.id);
    if (!cur.remoteId) return null;
    try {
      const f = await api.getFile(c.auth, cur.remoteId, "id,size,md5Checksum,trashed");
      return {
        size: Number(f.size ?? -1),
        md5: f.md5Checksum ?? null,
        trashed: f.trashed === true,
      };
    } catch (e) {
      if (e instanceof GoogleError && e.kind === "not_found") return null;
      throw e;
    }
  }

  /**
   * Make the staged file readable by the probe and the head check: it is registered as a node of the
   * library's storage under a staging key, so it goes through the same proxied read as playback.
   */
  function stagedAccess(lib: Library, file: FileRow, info: { size: number; md5: string | null }) {
    const storage = rt().storageFor(lib.id);
    const cur = fileRow(file.id);
    const rel = `${STAGING_NAME}/${file.id}${extOf(file.name)}`;
    const release = storage.registerStaged(rel, {
      fileId: cur.remoteId as string,
      parentId: null,
      name: file.name,
      mime: file.contentType,
      size: info.size,
      md5: info.md5,
      modified: null,
      created: null,
      trashed: false,
    });
    return { storage, key: `${lib.prefix}${rel}`, release };
  }

  // --- placement and publish -----------------------------------------------------------------------

  /**
   * Resolve the destination folder chain (creating only what is absent) and look for a file of the final
   * name. New folders enter the node cache at once so the targeted scan sees them.
   */
  async function destination(lib: Library, rel: string) {
    const c = ctx(lib);
    const segs = rel.split("/");
    const name = segs.pop() as string;
    let parent = c.rootId;
    for (const seg of segs) {
      const f = await ensureFolder(c, lib.id, parent, seg, undefined, true);
      if (f.created) rt().sync.upsertNodes(lib.id, [folderNode(f.id, parent, seg)]);
      parent = f.id;
    }
    const existing = await api.listFiles(c.auth, {
      q: `'${escapeQ(parent)}' in parents and trashed=false and name='${escapeQ(name)}'`,
      fields: "id,name,size,md5Checksum",
      pageSize: 5,
      driveId: c.cfg.driveId ?? undefined,
    });
    return { parentId: parent, name, existingId: existing.files[0]?.id ?? null };
  }

  /** Publish: one metadata-only move out of staging into the destination, then the node-cache row. */
  async function publish(
    lib: Library,
    file: FileRow,
    dest: { parentId: string; name: string },
  ): Promise<{ md5: string | null }> {
    const c = ctx(lib);
    const cur = fileRow(file.id);
    const upload = db.select().from(uploads).where(eq(uploads.id, file.uploadId)).get();
    const staging = await uploadFolder(lib, c, upload?.id ?? file.uploadId, true);
    const moved = await writer.move(c.auth, lib.id, {
      fileId: cur.remoteId as string,
      addParent: dest.parentId,
      removeParent: staging as string,
      name: dest.name,
    });
    rt().sync.upsertNodes(lib.id, [
      {
        fileId: moved.id,
        parentId: dest.parentId,
        name: dest.name,
        mime: moved.mimeType ?? file.contentType,
        size: moved.size === undefined ? file.size : Number(moved.size),
        md5: moved.md5Checksum ?? null,
        modified: moved.modifiedTime ? Date.parse(moved.modifiedTime) : d.now(),
        created: moved.createdTime ? Date.parse(moved.createdTime) : d.now(),
        trashed: false,
      },
    ]);
    return { md5: moved.md5Checksum ?? null };
  }

  /** Move a ledger file to Drive's bin. Already gone counts as done. Pre-existing files are refused by the guard. */
  async function trashLedger(lib: Library, remoteId: string): Promise<void> {
    const c = ctx(lib);
    try {
      await writer.trash(c.auth, lib.id, remoteId);
    } catch (e) {
      if (!(e instanceof GoogleError && e.kind === "not_found")) throw mapError(e, lib);
    }
    // The targeted scan that follows must not see the file: do not wait for the changes feed.
    rt().sync.removeNode(lib.id, remoteId);
  }

  /** Can staging be cleaned right now? (Drive writes on, credential connected.) */
  function canClean(lib: Library): boolean {
    if (config.readOnly || !config.enabled) return false;
    try {
      ctx(lib);
      return true;
    } catch {
      return false;
    }
  }

  /** Cancel one file: trash its staged copy when there is one. The unfinished session lapses by itself. */
  async function discardFile(lib: Library, file: FileRow): Promise<void> {
    if (!canClean(lib) || !file.remoteId) return;
    const c = ctx(lib);
    await trashQuiet(lib, c, file.remoteId);
  }

  /** The upload's staging folder goes to the bin: this also discards unfinished resumable data. */
  async function cleanupUpload(lib: Library, uploadId: string): Promise<void> {
    if (!canClean(lib)) return;
    try {
      const c = ctx(lib);
      const id = await uploadFolder(lib, c, uploadId, false);
      if (!id) return;
      await trashQuiet(lib, c, id);
      uploadFolders.delete(`${lib.id}\u0000${uploadId}`);
      guard.forgetStaging(lib.id, id);
    } catch (e) {
      d.logger.warn(
        { err: e instanceof Error ? e.message : String(e) },
        "drive staging folder cleanup failed",
      );
    }
  }

  /** Janitor: staging folders of finished sessions, and orphans (no row) older than the session TTL. */
  async function sweepOrphans(ttlMs: number): Promise<{ trashed: number }> {
    let trashed = 0;
    if (config.readOnly || !config.enabled) return { trashed };
    for (const lib of rt().syncedLibraryRows()) {
      if (!canClean(lib)) continue;
      try {
        const c = ctx(lib);
        const root = await stagingRoot(lib, c, false);
        if (!root) continue;
        // Conservative: only what SoundBucket made itself. The staging folder must carry our marker
        // (a user's own folder of that name never does), and a child is trashed only when it is a
        // folder named like an upload id that carries our `sb_upload` mark for that same id.
        const rootInfo = await api.getFile(c.auth, root, "id,appProperties");
        if (rootInfo.appProperties?.sb_staging !== "1") {
          d.logger.warn(
            { libraryId: lib.id },
            "drive staging sweep skipped: the folder is not marked as SoundBucket's",
          );
          continue;
        }
        let pageToken: string | undefined;
        do {
          const page = await api.listFiles(c.auth, {
            q: `'${escapeQ(root)}' in parents and trashed=false`,
            fields: "id,name,mimeType,createdTime,appProperties",
            pageToken,
            driveId: c.cfg.driveId ?? undefined,
          });
          for (const f of page.files) {
            const name = f.name ?? "";
            if (
              f.mimeType !== FOLDER_MIME ||
              !UUID.test(name) ||
              f.appProperties?.sb_upload !== name
            ) {
              d.logger.warn(
                { libraryId: lib.id },
                "drive staging sweep left an item that SoundBucket did not create",
              );
              continue;
            }
            const row = db.select().from(uploads).where(eq(uploads.id, name)).get();
            const age = d.now() - Date.parse(f.createdTime ?? "");
            const finished =
              row &&
              row.status !== "open" &&
              row.status !== "completing" &&
              d.now() - row.updatedAt > TERMINAL_GRACE_MS;
            const orphan = !row && age > ttlMs;
            if (finished || orphan) {
              guard.noteStaging(lib.id, f.id);
              await trashQuiet(lib, c, f.id);
              uploadFolders.delete(`${lib.id}\u0000${name}`);
              trashed++;
            }
          }
          pageToken = page.nextPageToken;
        } while (pageToken);
      } catch (e) {
        d.logger.warn(
          { err: e instanceof Error ? e.message : String(e) },
          "drive staging sweep failed",
        );
      }
    }
    return { trashed };
  }

  // A disconnect wipes the session URIs and ends the credential's open sessions.
  d.drive.credentials.onWipe((credentialId) => {
    const libs = db
      .select({ id: libraries.id })
      .from(libraries)
      .where(eq(libraries.credentialId, credentialId))
      .all()
      .map((l) => l.id);
    if (libs.length === 0) return;
    const sessions = db
      .select({ id: uploads.id, status: uploads.status })
      .from(uploads)
      .where(and(inArray(uploads.libraryId, libs), inArray(uploads.status, ["open", "completing"])))
      .all();
    const t = d.now();
    for (const s of sessions) {
      db.update(uploadFiles)
        .set({
          remoteSessionEnc: null,
          status: s.status === "open" ? "cancelled" : "rejected",
          ...(s.status === "open" ? {} : { rejectCode: "storage_error" }),
          updatedAt: t,
        })
        .where(
          and(
            eq(uploadFiles.uploadId, s.id),
            inArray(uploadFiles.status, ["pending", "uploading", "uploaded", "verifying"]),
          ),
        )
        .run();
      db.update(uploads)
        .set({
          status: s.status === "open" ? "aborted" : "failed",
          error: "Google Drive was disconnected",
          completedAt: t,
          updatedAt: t,
        })
        .where(eq(uploads.id, s.id))
        .run();
    }
    db.update(uploadFiles)
      .set({ remoteSessionEnc: null })
      .where(
        and(
          isNotNull(uploadFiles.remoteSessionEnc),
          inArray(
            uploadFiles.uploadId,
            db.select({ id: uploads.id }).from(uploads).where(inArray(uploads.libraryId, libs)),
          ),
        ),
      )
      .run();
    for (const l of libs) {
      sticky.delete(l);
      stagingRoots.delete(l);
      for (const k of uploadFolders.keys()) if (k.startsWith(`${l}\u0000`)) uploadFolders.delete(k);
    }
  });

  return {
    guard,
    writer,
    availability,
    assertAvailable,
    mayUpload,
    sequenceOf,
    sendPart,
    statusOf,
    finishFile,
    stat,
    stagedAccess,
    destination,
    publish,
    trashLedger,
    discardFile,
    cleanupUpload,
    sweepOrphans,
    canClean,
    mapError,
    /** A manual or full refresh re-checks write ability: forget sticky failures. */
    clearSticky(libraryId: string): void {
      sticky.delete(libraryId);
    },
    storageFor: (libraryId: string) => rt().storageFor(libraryId),
    libraryRow: (id: string) => rt().libraryRow(id),
    /** Test hook: the cached staging folder ids. */
    _staging: () => ({ roots: stagingRoots, uploads: uploadFolders }),
  };
}

export type DriveUploads = ReturnType<typeof createDriveUploads>;
