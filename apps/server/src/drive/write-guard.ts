/**
 * The Drive write guard (PHASE6-SPEC hard rule 7, 6a.15). Every write SoundBucket makes to Drive goes
 * through `DriveWriter`, and every `DriveWriter` method asks this guard first. It allows exactly:
 *
 *   - create a folder inside the library root's tree or the staging folders,
 *   - start a resumable upload session inside a staging folder,
 *   - send bytes of such a session,
 *   - move a *staged* file out of staging into the library tree (publish),
 *   - trash a staged file, a staging folder, or a file in the upload ledger,
 *   - podcast libraries only (DRIVE-PODCASTS-SPEC P2): start a resumable upload directly inside a
 *     recorded show folder (a folder node directly under the library root), and trash a recorded
 *     episode file of such a folder (the caller has re-checked its `appProperties` just before).
 *
 * Everything else is refused and counted (`sb_drive_write_refused_total`): `files.delete`,
 * `emptyTrash`, `permissions.*`, `drives.*`, any id outside the library's tree. Those operations do not
 * exist in `DriveApi` or `DriveWriter` at all, so a refusal here means a bug or an attack, not a
 * normal path. The guard cannot be bypassed from `uploads/`: it has no handle on `DriveApi`.
 */
import { and, eq, isNull } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { uploadedObjects, uploadFiles, uploads } from "../db/schema.js";
import type { Auth } from "../google/client.js";
import type { DriveApi, DriveFile, ResumableProgress } from "../google/drive.js";
import type { DriveMetrics } from "../google/metrics.js";
import { FOLDER_MIME, STAGING_NAME } from "./tree.js";

export class DriveWriteRefusedError extends Error {
  constructor(readonly op: string) {
    super(`drive write refused: ${op}`);
    this.name = "DriveWriteRefusedError";
  }
}

export type WriteCall =
  | { op: "files.create_folder"; libraryId: string; parentId: string }
  | { op: "files.resumable_start"; libraryId: string; parentId: string }
  | { op: "files.upload_chunk"; libraryId: string }
  | {
      op: "files.move";
      libraryId: string;
      fileId: string;
      addParent: string;
      removeParent: string;
    }
  | { op: "files.trash"; libraryId: string; fileId: string }
  | { op: "files.podcast_upload_start"; libraryId: string; parentId: string }
  | { op: "files.podcast_trash"; libraryId: string; fileId: string }
  /** Anything not listed above (`files.delete`, `permissions.create`, `emptyTrash`, ...). */
  | { op: string; libraryId: string; [k: string]: unknown };

export interface GuardScope {
  rootId: string;
  /** The id is the root or a folder/file of the library's cached tree. */
  inTree(id: string): boolean;
  /** The library's kind (`book`, `music`, `podcast`). */
  kind?: string;
  /** The recorded node row of an id in this library (`drive_nodes`), if any. */
  node?(id: string): { parentId: string | null; mime: string; trashed: boolean } | undefined;
}

export interface GuardDeps {
  db: Db;
  scope: (libraryId: string) => GuardScope | null;
  metrics?: Pick<DriveMetrics, "writeRefused" | "requests">;
  /** `SB_DRIVE_READ_ONLY`. Read late so a test can flip it. */
  readOnly: () => boolean;
}

export class DriveWriteGuard {
  private readonly staging = new Map<string, Set<string>>();

  constructor(private readonly d: GuardDeps) {}

  /** The uploads code found or created a staging folder; later writes may target it. */
  noteStaging(libraryId: string, folderId: string): void {
    const s = this.staging.get(libraryId) ?? new Set<string>();
    s.add(folderId);
    this.staging.set(libraryId, s);
  }

  forgetStaging(libraryId: string, folderId: string): void {
    this.staging.get(libraryId)?.delete(folderId);
  }

  isStaging(libraryId: string, id: string): boolean {
    return this.staging.get(libraryId)?.has(id) ?? false;
  }

  private isStagedFile(libraryId: string, fileId: string): boolean {
    return (
      this.d.db
        .select({ id: uploadFiles.id })
        .from(uploadFiles)
        .innerJoin(uploads, eq(uploads.id, uploadFiles.uploadId))
        .where(and(eq(uploads.libraryId, libraryId), eq(uploadFiles.remoteId, fileId)))
        .get() !== undefined
    );
  }

  private isLedgerFile(libraryId: string, fileId: string): boolean {
    return (
      this.d.db
        .select({ id: uploadedObjects.id })
        .from(uploadedObjects)
        .where(
          and(
            eq(uploadedObjects.libraryId, libraryId),
            eq(uploadedObjects.remoteId, fileId),
            isNull(uploadedObjects.deletedAt),
          ),
        )
        .get() !== undefined
    );
  }

  private refuse(call: WriteCall, why: string): never {
    this.d.metrics?.writeRefused.inc();
    this.d.metrics?.requests.inc({ op: "files.update", outcome: "refused" });
    throw new DriveWriteRefusedError(`${call.op} (${why})`);
  }

  /** A recorded, untrashed folder directly under the library root (a podcast show folder). */
  private isShowFolder(scope: GuardScope, id: string): boolean {
    const n = scope.node?.(id);
    return n !== undefined && !n.trashed && n.mime === FOLDER_MIME && n.parentId === scope.rootId;
  }

  /** Throws `DriveWriteRefusedError` unless the call is one of the allowed shapes. */
  check(call: WriteCall): void {
    if (this.d.readOnly()) this.refuse(call, "read_only");
    const scope = this.d.scope(call.libraryId);
    if (!scope) this.refuse(call, "no_library");
    const lib = call.libraryId;
    const inside = (id: string) => scope.inTree(id) || this.isStaging(lib, id);
    switch (call.op) {
      case "files.create_folder":
        if (!inside((call as { parentId: string }).parentId)) this.refuse(call, "parent_outside");
        return;
      case "files.resumable_start":
        if (!this.isStaging(lib, (call as { parentId: string }).parentId)) {
          this.refuse(call, "parent_not_staging");
        }
        return;
      case "files.upload_chunk":
        return;
      case "files.move": {
        const c = call as { fileId: string; addParent: string; removeParent: string };
        if (!this.isStagedFile(lib, c.fileId)) this.refuse(call, "not_staged");
        if (!scope.inTree(c.addParent)) this.refuse(call, "destination_outside");
        if (!this.isStaging(lib, c.removeParent)) this.refuse(call, "source_not_staging");
        return;
      }
      case "files.trash": {
        const id = (call as { fileId: string }).fileId;
        if (
          !(this.isStaging(lib, id) || this.isStagedFile(lib, id) || this.isLedgerFile(lib, id))
        ) {
          this.refuse(call, "not_ours");
        }
        return;
      }
      case "files.podcast_upload_start": {
        const parent = (call as { parentId: string }).parentId;
        if (scope.kind !== "podcast") this.refuse(call, "not_a_podcast_library");
        if (!this.isShowFolder(scope, parent)) this.refuse(call, "parent_not_show_folder");
        return;
      }
      case "files.podcast_trash": {
        const id = (call as { fileId: string }).fileId;
        if (scope.kind !== "podcast") this.refuse(call, "not_a_podcast_library");
        const n = scope.node?.(id);
        if (!n || n.trashed || n.mime === FOLDER_MIME || n.parentId === null) {
          this.refuse(call, "not_recorded");
        }
        if (!this.isShowFolder(scope, n.parentId)) this.refuse(call, "not_in_show_folder");
        return;
      }
      default:
        this.refuse(call, "operation_not_allowed");
    }
  }
}

/**
 * The only write surface of `DriveApi`. Each method checks the guard, then calls Google. There is no
 * method for `files.delete`, `emptyTrash`, `permissions.*` or `drives.*` (a test asserts that).
 */
export class DriveWriter {
  constructor(
    private readonly api: DriveApi,
    readonly guard: DriveWriteGuard,
  ) {}

  async createFolder(
    auth: Auth,
    libraryId: string,
    a: { parentId: string; name: string; appProperties?: Record<string, string> },
  ): Promise<DriveFile> {
    this.guard.check({ op: "files.create_folder", libraryId, parentId: a.parentId });
    return this.api.createFolder(auth, a);
  }

  async startUpload(
    auth: Auth,
    libraryId: string,
    a: {
      name: string;
      parentId: string;
      mimeType: string;
      size: number;
      appProperties: Record<string, string>;
    },
  ): Promise<string> {
    this.guard.check({ op: "files.resumable_start", libraryId, parentId: a.parentId });
    return this.api.startResumable(auth, a);
  }

  /** Podcast libraries: a resumable session directly inside a recorded show folder. */
  async startPodcastUpload(
    auth: Auth,
    libraryId: string,
    a: {
      name: string;
      parentId: string;
      mimeType: string;
      size: number;
      appProperties: Record<string, string>;
    },
  ): Promise<string> {
    this.guard.check({ op: "files.podcast_upload_start", libraryId, parentId: a.parentId });
    return this.api.startResumable(auth, a);
  }

  async putChunk(
    auth: Auth,
    libraryId: string,
    sessionUri: string,
    a: Parameters<DriveApi["putChunk"]>[2],
  ): Promise<ResumableProgress> {
    this.guard.check({ op: "files.upload_chunk", libraryId });
    return this.api.putChunk(auth, sessionUri, a);
  }

  /** Asking how much arrived writes nothing; it still only runs for a session of this library. */
  async uploadStatus(
    auth: Auth,
    libraryId: string,
    sessionUri: string,
    total: number,
  ): Promise<ResumableProgress> {
    this.guard.check({ op: "files.upload_chunk", libraryId });
    return this.api.uploadStatus(auth, sessionUri, total);
  }

  async move(
    auth: Auth,
    libraryId: string,
    a: { fileId: string; addParent: string; removeParent: string; name: string },
  ): Promise<DriveFile> {
    this.guard.check({ op: "files.move", libraryId, ...a });
    return this.api.moveFile(auth, a.fileId, a);
  }

  async trash(auth: Auth, libraryId: string, fileId: string): Promise<DriveFile> {
    this.guard.check({ op: "files.trash", libraryId, fileId });
    return this.api.trashFile(auth, fileId);
  }

  /** Podcast libraries: move a recorded episode copy to Drive's bin (never a permanent delete). */
  async trashPodcastCopy(auth: Auth, libraryId: string, fileId: string): Promise<DriveFile> {
    this.guard.check({ op: "files.podcast_trash", libraryId, fileId });
    return this.api.trashFile(auth, fileId);
  }
}

export { STAGING_NAME };
