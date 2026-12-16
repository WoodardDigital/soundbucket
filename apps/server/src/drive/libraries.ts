/**
 * Drive libraries (PHASE6-SPEC 6a.5): creation on a folder, the owner-or-admin status view, deletion
 * (rows only, never Drive). A Drive library is a normal `libraries` row with `storage_type = 'gdrive'`;
 * everything above storage only sees its virtual keys.
 */
import { eq } from "drizzle-orm";
import { z } from "zod";
import { DriveLimitError } from "../auth/libraries.js";
import type { Db } from "../db/client.js";
import { type BookLayout, type Library, type User, users } from "../db/schema.js";
import { HttpError, notFound } from "../http/errors.js";
import type { DriveService } from "./index.js";
import type { DriveLibraryConfig } from "./lib-config.js";
import { parseLibraryConfig } from "./lib-config.js";
import type { DriveRuntime } from "./runtime.js";
import { driveHttpError } from "./service.js";

export const CreateDriveLibrary = z.object({
  name: z.string(),
  kind: z.enum(["book", "music", "podcast", "sermon"]),
  bookLayout: z.enum(["folders", "sermons"]).optional(),
  source: z.object({
    type: z.literal("gdrive"),
    connectionId: z.string().min(1).max(64),
    folder: z.string().max(2048).optional(),
  }),
});
export type CreateDriveLibrary = z.infer<typeof CreateDriveLibrary>;

export interface DriveLibrariesDeps {
  db: Db;
  drive: DriveService;
  runtime: () => DriveRuntime;
  createRow: (input: {
    name: string;
    kind: "book" | "music" | "podcast" | "sermon";
    bookLayout?: BookLayout;
    ownerUserId: string;
    credentialId: string;
    maxDriveLibraries: number | null;
    storageConfigJson: string;
  }) => Library;
  removeRow: (id: string) => boolean;
  getRow: (id: string) => Library | undefined;
}

export const PODCAST_NEEDS_WRITE_MESSAGE =
  "Podcasts are saved into the folder, so SoundBucket needs permission to add files there. Reconnect with uploads allowed, or pick a folder you can write to.";

export function createDriveLibraries(d: DriveLibrariesDeps) {
  const err = (status: number, code: string, message: string) =>
    new HttpError(status, code, message);
  const podcastNeedsWrite = () =>
    err(409, "drive_podcast_needs_write", PODCAST_NEEDS_WRITE_MESSAGE);

  return {
    /** `POST /api/libraries` with `source.type = "gdrive"`. The caller starts the first scan. */
    async create(user: User, body: CreateDriveLibrary): Promise<Library> {
      const { config } = d.drive;
      if (!config.enabled)
        throw err(409, "drive_disabled", "Google Drive is turned off on this server.");
      if (!d.drive.canConnect(user)) {
        throw err(
          403,
          "drive_not_allowed",
          "An administrator has not enabled Google Drive for your account.",
        );
      }
      // Fresh limit: the user row may have changed since the session was loaded.
      const fresh = d.db.select().from(users).where(eq(users.id, user.id)).get() ?? user;
      const limit = d.drive.limitFor(fresh);
      if (limit !== null && d.drive.credentials.ownedDriveLibraries(user.id) >= limit) {
        throw err(409, "drive_limit", "You already have the maximum number of Drive libraries.");
      }
      // 404 unless the connection is the caller's own (a user can never name another's id).
      const cred = d.drive.credentials.get(body.source.connectionId);
      if (!cred || cred.userId !== user.id) throw notFound("connection");
      if (cred.status !== "connected") {
        throw err(409, "drive_needs_reconnect", "Reconnect Google Drive.");
      }
      // DRIVE-PODCASTS-SPEC P1: preserved episodes are written into the folder, so a podcast library
      // needs a connection and folder SoundBucket can write to (and Drive writes switched on).
      if (body.kind === "podcast" && (config.readOnly || cred.scopeLevel === "read")) {
        throw podcastNeedsWrite();
      }
      let folder: Awaited<ReturnType<DriveService["inspectFolder"]>>;
      try {
        folder = await d.drive.inspectFolder(user, {
          connectionId: cred.id,
          folder: body.source.folder,
        });
      } catch (e) {
        throw driveHttpError(e);
      }
      if (body.kind === "podcast" && !folder.writable) throw podcastNeedsWrite();
      const cfg: DriveLibraryConfig = {
        rootId: folder.id,
        rootName: folder.name,
        driveId: folder.driveId,
        driveType: folder.driveType,
        writable: folder.writable,
        writeBlockedReason: folder.writeBlockedReason,
        scopeLevel: cred.scopeLevel,
        includePicks: false,
      };
      try {
        return d.createRow({
          name: body.name,
          kind: body.kind,
          bookLayout: body.bookLayout,
          ownerUserId: user.id,
          credentialId: cred.id,
          maxDriveLibraries: limit,
          storageConfigJson: JSON.stringify(cfg),
        });
      } catch (e) {
        if (e instanceof DriveLimitError) {
          throw err(409, "drive_limit", "You already have the maximum number of Drive libraries.");
        }
        throw e;
      }
    },

    /** `GET /api/libraries/:id/drive`: owner or admin; everyone else gets a 404. */
    view(user: User, libraryId: string) {
      const lib = d.getRow(libraryId);
      if (!lib || lib.storageType !== "gdrive" || (lib.ownerUserId !== user.id && !user.isAdmin)) {
        throw notFound("library");
      }
      const cfg = parseLibraryConfig(lib.storageConfigJson);
      const cred = lib.credentialId ? d.drive.credentials.get(lib.credentialId) : undefined;
      const rt = d.runtime();
      const st = rt.sync.state(lib.id);
      return {
        status: cred?.status ?? "revoked",
        statusDetail: cred?.statusDetail ?? null,
        accountEmail: cred?.accountEmail ?? null,
        rootName: cfg.rootName,
        scopeLevel: cfg.scopeLevel,
        writable: cfg.writable,
        writeBlockedReason: cfg.writeBlockedReason,
        lastScanAt: st?.lastFullAt ?? null,
        lastChangesAt: st?.lastChangesAt ?? null,
        nodes: rt.sync.count(lib.id),
      };
    },

    /** `DELETE /api/libraries/:id` for a Drive library: rows and caches only, never anything in Drive. */
    delete(user: User, libraryId: string): Library {
      const lib = d.getRow(libraryId);
      if (!lib || lib.storageType !== "gdrive" || (lib.ownerUserId !== user.id && !user.isAdmin)) {
        throw notFound("library");
      }
      const rt = d.runtime();
      rt.probe.revokeLibrary(lib.id);
      rt.cache.purgeLibrary(lib.id);
      rt.sync.invalidate(lib.id);
      d.removeRow(lib.id);
      return lib;
    },
  };
}

export type DriveLibraries = ReturnType<typeof createDriveLibraries>;
