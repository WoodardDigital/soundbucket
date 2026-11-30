/**
 * `DriveStorage`: the Google Drive adapter of the `Storage` interface (PHASE6-SPEC 6a.15). Reads are
 * served from the node cache (list, head) and the proxied reader (bytes); `probeInput` hands ffprobe a
 * loopback URL, never a Google one. The library's credential is resolved from its row on every call and
 * must belong to the library's owner (rule 4): an edited `credential_id` is an error, not a fallback.
 * Writes arrive with the upload batch; nothing here can write to Drive.
 */
import { eq } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { libraries } from "../db/schema.js";
import { GoogleError } from "../google/errors.js";
import { HttpError } from "../http/errors.js";
import { parseRange } from "../playback/range.js";
import type {
  Storage,
  StorageCapabilities,
  StorageHead,
  StorageObject,
  StorageRead,
} from "../storage/storage.js";
import { type CredentialsService, CredentialUnavailableError } from "./credentials.js";
import { type DriveLibraryConfig, parseLibraryConfig } from "./lib-config.js";
import { podcastNodeAt } from "./podcast-store.js";
import type { ProbeProxy } from "./probe-proxy.js";
import type { DriveReader } from "./reader.js";
import { driveHttpError } from "./service.js";
import type { DriveSync } from "./sync.js";
import { extOf, type NodeRow } from "./tree.js";

export const DRIVE_CAPABILITIES: StorageCapabilities = {
  directUrl: false,
  rangeReads: true,
  serverSideMove: true,
  parallelParts: false,
  changeFeed: true,
  metersQuota: false,
  maxFileBytes: 5 * 1024 ** 4,
};

export interface DriveStorageDeps {
  db: Db;
  sync: DriveSync;
  reader: DriveReader;
  credentials: CredentialsService;
  probe: () => ProbeProxy | null;
  api: { about(auth: { credentialId: string }): Promise<unknown> };
}

interface Resolved {
  prefix: string;
  kind: string;
  cfg: DriveLibraryConfig;
  credentialId: string;
  ownerUserId: string;
}

/** An unavailable credential or a Google failure, as the API's mapped error. */
export function toHttpError(e: unknown): HttpError | unknown {
  if (e instanceof GoogleError && e.kind === "unplayable") {
    return new HttpError(422, "item_unplayable", "Google Drive will not serve this file.");
  }
  if (e instanceof GoogleError || e instanceof CredentialUnavailableError) return driveHttpError(e);
  return e;
}

export class DriveStorage implements Storage {
  readonly kind = "gdrive" as const;
  readonly capabilities = DRIVE_CAPABILITIES;

  constructor(
    private readonly d: DriveStorageDeps,
    readonly libraryId: string,
  ) {}

  /** The library row, its config, and (for Google calls) the owner-checked connected credential. */
  private resolve(needGoogle: boolean): Resolved {
    const row = this.d.db.select().from(libraries).where(eq(libraries.id, this.libraryId)).get();
    if (!row || row.storageType !== "gdrive") throw new CredentialUnavailableError("not_found");
    const cfg = parseLibraryConfig(row.storageConfigJson);
    if (!needGoogle) {
      return {
        prefix: row.prefix,
        kind: row.kind,
        cfg,
        credentialId: row.credentialId ?? "",
        ownerUserId: "",
      };
    }
    const cred = this.d.credentials.forOwner(row.credentialId, row.ownerUserId);
    if (cred.status !== "connected") throw new CredentialUnavailableError("needs_reconnect");
    return {
      prefix: row.prefix,
      kind: row.kind,
      cfg,
      credentialId: cred.id,
      ownerUserId: cred.userId,
    };
  }

  private relative(prefix: string, key: string): string | null {
    return key.startsWith(prefix) ? key.slice(prefix.length) : null;
  }

  /** Files being uploaded (staged, not in the tree): readable by the probe under a staging key until released. */
  private readonly staged = new Map<string, NodeRow>();

  /** Make a staged file readable under `rel` (a `.soundbucket-incoming/...` key). Returns the release. */
  registerStaged(rel: string, node: NodeRow): () => void {
    this.staged.set(rel, node);
    return () => void this.staged.delete(rel);
  }

  private node(r: Resolved, key: string): NodeRow | null {
    const rel = this.relative(r.prefix, key);
    if (rel === null) return null;
    if (r.kind === "podcast") {
      // Preserved podcast copies (any container, `.mp4` and `.wav` included) are looked up by their
      // recorded show folder and name; a podcast library has no scanned tree.
      return podcastNodeAt(this.d.db, this.libraryId, r.cfg.rootId, rel);
    }
    return (
      this.d.sync.tree(this.libraryId, r.cfg.rootId).files.get(rel) ?? this.staged.get(rel) ?? null
    );
  }

  /** Throws the mapped error when playback is impossible right now (credential state), else returns. */
  assertPlayable(): void {
    try {
      this.resolve(true);
    } catch (e) {
      throw toHttpError(e);
    }
  }

  async *list(prefix = ""): AsyncGenerator<StorageObject> {
    const r = this.resolve(false);
    const tree = this.d.sync.tree(this.libraryId, r.cfg.rootId);
    for (const key of [...tree.files.keys()].sort()) {
      const full = r.prefix + key;
      if (!full.startsWith(prefix)) continue;
      const n = tree.files.get(key) as NodeRow;
      yield {
        key: full,
        size: n.size ?? 0,
        ...(n.md5 ? { etag: n.md5 } : {}),
        ...(n.modified !== null ? { lastModified: new Date(n.modified) } : {}),
      };
    }
  }

  async listPrefixes(prefix = ""): Promise<string[]> {
    const r = this.resolve(false);
    const rel = this.relative(r.prefix, prefix);
    if (rel === null) return [];
    const tree = this.d.sync.tree(this.libraryId, r.cfg.rootId);
    return tree.subfolders(rel).map((p) => r.prefix + p);
  }

  async head(key: string): Promise<StorageHead | null> {
    const r = this.resolve(false);
    const n = this.node(r, key);
    if (!n) return null;
    return {
      size: n.size ?? 0,
      ...(n.md5 ? { etag: n.md5 } : {}),
      ...(n.modified !== null ? { lastModified: new Date(n.modified) } : {}),
      metadata: {},
    };
  }

  private async open(
    key: string,
    start: number,
    end: number | null,
    o: { ifMatch?: string; signal?: AbortSignal; waitForSlot?: boolean },
  ) {
    let r: Resolved;
    try {
      r = this.resolve(true);
    } catch (e) {
      throw toHttpError(e);
    }
    const n = this.node(r, key);
    if (!n) throw new HttpError(404, "not_found", "item not found");
    try {
      return await this.d.reader.read(
        { libraryId: this.libraryId, credentialId: r.credentialId, node: n },
        {
          start,
          end: end ?? (n.size ?? 0) - 1,
          signal: o.signal,
          ifMatch: o.ifMatch?.replace(/^"+|"+$/g, ""),
          waitForSlot: o.waitForSlot,
        },
      );
    } catch (e) {
      throw toHttpError(e);
    }
  }

  async getObject(
    key: string,
    o: { range?: string; ifMatch?: string; signal?: AbortSignal } = {},
  ): Promise<StorageRead> {
    let r: Resolved;
    try {
      r = this.resolve(false);
    } catch (e) {
      throw toHttpError(e);
    }
    const n = this.node(r, key);
    if (!n) throw new HttpError(404, "not_found", "item not found");
    const size = n.size ?? 0;
    const rng = parseRange(o.range, size);
    if (rng.kind === "unsatisfiable") throw new HttpError(416, "range_not_satisfiable", "range");
    const start = rng.kind === "partial" ? rng.start : 0;
    const end = rng.kind === "partial" ? rng.end : size - 1;
    const out = await this.open(key, start, end, o);
    return {
      body: out.body,
      contentLength: out.length,
      ...(rng.kind === "partial" ? { contentRange: `bytes ${start}-${end}/${out.size}` } : {}),
      ...(out.etag ? { etag: out.etag } : {}),
    };
  }

  async getBytes(key: string, maxBytes: number): Promise<Buffer | null> {
    let r: Resolved;
    try {
      r = this.resolve(false);
    } catch (e) {
      throw toHttpError(e);
    }
    const n = this.node(r, key);
    if (!n) throw new HttpError(404, "not_found", "item not found");
    if ((n.size ?? 0) > maxBytes) return null;
    const out = await this.open(key, 0, null, {});
    const chunks: Buffer[] = [];
    for await (const c of out.body) chunks.push(c as Buffer);
    return Buffer.concat(chunks);
  }

  /** Bytes for the probe proxy: size known from the node cache, read through the same code as playback. */
  asProbeSource() {
    return {
      stat: (key: string) => {
        try {
          const r = this.resolve(false);
          const n = this.node(r, key);
          return n ? { size: n.size ?? 0, etag: n.md5, fileId: n.fileId } : null;
        } catch {
          return null;
        }
      },
      read: async (key: string, o: { start: number; end: number; signal?: AbortSignal }) => {
        const out = await this.open(key, o.start, o.end, {
          signal: o.signal,
          waitForSlot: true,
        });
        return { body: out.body, length: out.length };
      },
    };
  }

  async probeInput(
    key: string,
    _ttlSec: number,
    _extHint?: string,
  ): Promise<{ url: string; ext: string; release(): void }> {
    const r = this.resolve(true);
    const node = this.node(r, key);
    if (!node) throw new HttpError(404, "not_found", "item not found");
    const proxy = this.d.probe();
    if (!proxy?.listening) throw new Error("the internal probe proxy is not running");
    const grant = proxy.register(this.libraryId, key, { fileId: node.fileId, md5: node.md5 });
    return { url: grant.url, ext: grant.ext || extOf(key), release: grant.release };
  }

  async healthCheck(): Promise<void> {
    const r = this.resolve(true);
    await this.d.api.about({ credentialId: r.credentialId });
  }
}
