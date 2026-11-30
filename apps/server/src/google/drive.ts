/**
 * Typed wrappers over the Drive v3 REST calls SoundBucket needs. Read calls only in this batch, plus
 * folder creation for the mode C root folder; later batches add media, changes and uploads. Every
 * request goes through `GoogleClient`, so rate limiting, retry and error mapping are not repeated here.
 */
import type { Readable } from "node:stream";
import type { Auth, GoogleClient } from "./client.js";
import { GoogleError } from "./errors.js";

/** Where a resumable upload stands: bytes Google committed, or the finished file. */
export type ResumableProgress = { done: false; received: number } | { done: true; file: DriveFile };

export const FOLDER_MIME = "application/vnd.google-apps.folder";

export interface DriveAbout {
  user: { emailAddress?: string; permissionId?: string; displayName?: string };
  storageQuota?: { limit?: string; usage?: string };
}

export interface DriveFile {
  id: string;
  name?: string;
  mimeType?: string;
  size?: string;
  md5Checksum?: string;
  modifiedTime?: string;
  createdTime?: string;
  trashed?: boolean;
  parents?: string[];
  driveId?: string;
  appProperties?: Record<string, string>;
  capabilities?: { canAddChildren?: boolean; canEdit?: boolean };
}

/** Escape a value for a Drive `q` string literal: backslash and single quote. */
export const escapeQ = (v: string): string => v.replace(/\\/g, "\\\\").replace(/'/g, "\\'");

const enc = encodeURIComponent;

export class DriveApi {
  constructor(private readonly g: GoogleClient) {}

  private url(path: string, q: Record<string, string | number | boolean | undefined>): string {
    const qs = Object.entries(q)
      .filter(([, v]) => v !== undefined)
      .map(([k, v]) => `${enc(k)}=${enc(String(v))}`)
      .join("&");
    return `${this.g.endpoints.driveApi}${path}${qs ? `?${qs}` : ""}`;
  }

  about(auth: Auth): Promise<DriveAbout> {
    return this.g.json<DriveAbout>(auth, {
      op: "about",
      url: this.url("/about", {
        fields: "user(emailAddress,permissionId,displayName),storageQuota",
      }),
    });
  }

  getFile(auth: Auth, fileId: string, fields: string): Promise<DriveFile> {
    return this.g.json<DriveFile>(auth, {
      op: "files.get",
      url: this.url(`/files/${enc(fileId)}`, { fields, supportsAllDrives: true }),
    });
  }

  async listFiles(
    auth: Auth,
    a: {
      q: string;
      fields: string;
      pageToken?: string;
      pageSize?: number;
      driveId?: string;
      orderBy?: string;
    },
  ): Promise<{ files: DriveFile[]; nextPageToken?: string }> {
    const r = await this.g.json<{ files?: DriveFile[]; nextPageToken?: string }>(auth, {
      op: "files.list",
      url: this.url("/files", {
        q: a.q,
        fields: `nextPageToken,files(${a.fields})`,
        pageSize: a.pageSize ?? 1000,
        pageToken: a.pageToken,
        supportsAllDrives: true,
        includeItemsFromAllDrives: true,
        corpora: a.driveId ? "drive" : "user",
        driveId: a.driveId,
        orderBy: a.orderBy,
      }),
    });
    return { files: r.files ?? [], nextPageToken: r.nextPageToken };
  }

  /** The user's Shared drives (read-only; the one `drives.*` call allowed, for the folder browser). */
  async listDrives(
    auth: Auth,
    a: { pageToken?: string } = {},
  ): Promise<{ drives: { id: string; name?: string }[]; nextPageToken?: string }> {
    const r = await this.g.json<{
      drives?: { id: string; name?: string }[];
      nextPageToken?: string;
    }>(auth, {
      op: "drives.list",
      url: this.url("/drives", {
        pageSize: 100,
        pageToken: a.pageToken,
        fields: "nextPageToken,drives(id,name)",
      }),
    });
    return { drives: r.drives ?? [], nextPageToken: r.nextPageToken };
  }

  /** Create a folder (metadata only). The caller decides where; the write guard arrives with uploads. */
  createFolder(
    auth: Auth,
    a: { name: string; parentId?: string; appProperties?: Record<string, string> },
  ): Promise<DriveFile> {
    return this.g.json<DriveFile>(auth, {
      op: "files.create",
      method: "POST",
      url: this.url("/files", { fields: "id,name,mimeType,parents", supportsAllDrives: true }),
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: a.name,
        mimeType: FOLDER_MIME,
        ...(a.parentId ? { parents: [a.parentId] } : {}),
        ...(a.appProperties ? { appProperties: a.appProperties } : {}),
      }),
    });
  }

  // --- uploads (PHASE6-SPEC 6a.10). Only `DriveWriter` (behind the write guard) calls these. ---------
  // There is deliberately no `files.delete`, `emptyTrash` or `permissions.*` here, and the only `drives.*` call is the read-only
  // `drives.list` (`listDrives`, folder browser).

  /** Fields every upload step asks for, so the final resource carries what the commit needs. */
  static readonly UPLOAD_FIELDS =
    "id,name,size,md5Checksum,parents,trashed,mimeType,modifiedTime,createdTime";

  /** Start a resumable session. Returns the `Location` URI after it passed the host/path check. */
  async startResumable(
    auth: Auth,
    a: {
      name: string;
      parentId: string;
      mimeType: string;
      size: number;
      appProperties: Record<string, string>;
    },
  ): Promise<string> {
    const res = await this.g.request(auth, {
      op: "upload",
      method: "POST",
      url: `${this.g.endpoints.driveUpload}/files?${new URLSearchParams({
        uploadType: "resumable",
        supportsAllDrives: "true",
        fields: DriveApi.UPLOAD_FIELDS,
      }).toString()}`,
      headers: {
        "content-type": "application/json; charset=UTF-8",
        "x-upload-content-type": a.mimeType,
        "x-upload-content-length": String(a.size),
      },
      body: JSON.stringify({
        name: a.name,
        parents: [a.parentId],
        appProperties: a.appProperties,
        mimeType: a.mimeType,
      }),
    });
    res.body.destroy();
    const loc = res.headers.location;
    if (typeof loc !== "string" || !this.isSessionUri(loc)) {
      throw this.blockedUri();
    }
    return loc;
  }

  private blockedUri(): GoogleError {
    this.g.noteBlocked("session_uri");
    return new GoogleError("blocked", "session_uri");
  }

  /**
   * A resumable session URI must be on the configured upload host, at `<upload base>/files`, with an
   * `upload_id`. Anything else is refused before it is ever used (a Location header is not trusted).
   */
  isSessionUri(uri: string): boolean {
    let u: URL;
    let base: URL;
    try {
      u = new URL(uri);
      base = new URL(this.g.endpoints.driveUpload);
    } catch {
      return false;
    }
    return (
      u.protocol === base.protocol &&
      u.host === base.host &&
      u.pathname === `${base.pathname}/files` &&
      (u.searchParams.get("upload_id") ?? "") !== ""
    );
  }

  /**
   * Send bytes of a resumable upload. `start..end` (inclusive) of `total`; the body is streamed once.
   * `308` means accepted so far (`received` bytes); `200/201` returns the finished file.
   */
  async putChunk(
    auth: Auth,
    sessionUri: string,
    a: { start: number; end: number; total: number; body: Readable; signal?: AbortSignal },
  ): Promise<ResumableProgress> {
    if (!this.isSessionUri(sessionUri)) throw this.blockedUri();
    const res = await this.g.upload(auth, {
      op: "upload",
      method: "PUT",
      url: sessionUri,
      headers: { "content-range": `bytes ${a.start}-${a.end}/${a.total}` },
      body: a.body,
      bodyLength: a.end - a.start + 1,
      passStatuses: [200, 201, 308],
      signal: a.signal,
      headersTimeoutMs: 15 * 60_000,
      idleTimeoutMs: 60_000,
    });
    return this.progress(res);
  }

  /** Ask how many bytes Google has committed (`Content-Range: bytes * /total`). */
  async uploadStatus(auth: Auth, sessionUri: string, total: number): Promise<ResumableProgress> {
    if (!this.isSessionUri(sessionUri)) throw this.blockedUri();
    const res = await this.g.request(auth, {
      op: "upload",
      method: "PUT",
      url: sessionUri,
      headers: { "content-range": `bytes */${total}` },
      body: Buffer.alloc(0),
      passStatuses: [200, 201, 308],
    });
    return this.progress(res);
  }

  private async progress(
    res: Awaited<ReturnType<GoogleClient["request"]>>,
  ): Promise<ResumableProgress> {
    if (res.status === 308) {
      res.body.destroy();
      const m = /^bytes=0-(\d+)$/.exec(String(res.headers.range ?? ""));
      return { done: false, received: m ? Number(m[1]) + 1 : 0 };
    }
    const chunks: Buffer[] = [];
    let n = 0;
    for await (const c of res.body) {
      n += (c as Buffer).length;
      if (n > 1024 * 1024) throw new GoogleError("bad_request", "too_large");
      chunks.push(c as Buffer);
    }
    let file: DriveFile;
    try {
      file = JSON.parse(Buffer.concat(chunks).toString("utf8")) as DriveFile;
    } catch {
      throw new GoogleError("bad_request", "bad_json");
    }
    return { done: true, file };
  }

  /** `files.update` with `addParents`/`removeParents` and a new name: the publish step (metadata only). */
  moveFile(
    auth: Auth,
    fileId: string,
    a: { addParent: string; removeParent: string; name: string },
  ): Promise<DriveFile> {
    return this.g.json<DriveFile>(auth, {
      op: "files.update",
      method: "PATCH",
      url: this.url(`/files/${enc(fileId)}`, {
        addParents: a.addParent,
        removeParents: a.removeParent,
        supportsAllDrives: true,
        fields: DriveApi.UPLOAD_FIELDS,
      }),
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: a.name }),
    });
  }

  /** Move to Drive's bin (recoverable). The only removal SoundBucket performs. */
  trashFile(auth: Auth, fileId: string): Promise<DriveFile> {
    return this.g.json<DriveFile>(auth, {
      op: "files.update",
      method: "PATCH",
      url: this.url(`/files/${enc(fileId)}`, { supportsAllDrives: true, fields: "id,trashed" }),
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ trashed: true }),
    });
  }

  startPageToken(auth: Auth, driveId?: string): Promise<{ startPageToken: string }> {
    return this.g.json(auth, {
      op: "changes.list",
      url: this.url("/changes/startPageToken", { supportsAllDrives: true, driveId }),
    });
  }

  /** One page of the changes feed (the whole Drive, not our folder: callers filter by ancestry). */
  changes(
    auth: Auth,
    a: { pageToken: string; driveId?: string },
  ): Promise<{
    changes?: { removed?: boolean; fileId?: string; file?: DriveFile }[];
    nextPageToken?: string;
    newStartPageToken?: string;
  }> {
    return this.g.json(auth, {
      op: "changes.list",
      url: this.url("/changes", {
        pageToken: a.pageToken,
        fields:
          "nextPageToken,newStartPageToken,changes(removed,fileId,file(id,name,mimeType,size,md5Checksum,modifiedTime,createdTime,parents,trashed))",
        pageSize: 1000,
        includeRemoved: true,
        supportsAllDrives: true,
        includeItemsFromAllDrives: true,
        spaces: "drive",
        driveId: a.driveId,
      }),
    });
  }

  /** URL of a file's bytes (`alt=media`). Never sent to a client or a subprocess. */
  mediaUrl(fileId: string): string {
    return this.url(`/files/${enc(fileId)}`, { alt: "media", supportsAllDrives: true });
  }

  /** Media request for the proxied playback reader. The caller consumes or destroys the body. */
  media(
    auth: Auth,
    fileId: string,
    o: { range?: string; signal?: AbortSignal; maxBytes: number },
  ): ReturnType<GoogleClient["request"]> {
    return this.g.request(auth, {
      op: "media",
      url: this.mediaUrl(fileId),
      range: o.range,
      signal: o.signal,
      maxBytes: o.maxBytes,
    });
  }

  /**
   * The app-created root folder of mode C with `drive.file` (`appProperties.sb_root=1`): reused when
   * it exists, created in the user's My Drive root otherwise (no duplicates after a reconnect).
   */
  async ensureAppRoot(auth: Auth, o: { create?: boolean } = {}): Promise<DriveFile> {
    const found = await this.listFiles(auth, {
      q: `appProperties has { key='sb_root' and value='1' } and trashed=false and mimeType='${FOLDER_MIME}'`,
      fields: "id,name,mimeType,parents",
      pageSize: 10,
    });
    const hit = found.files[0];
    if (hit) return hit;
    // `create: false` is the read-only server: find the folder, never make one.
    if (o.create === false) throw new GoogleError("not_found", "app_root_missing");
    return this.createFolder(auth, { name: "SoundBucket", appProperties: { sb_root: "1" } });
  }
}
