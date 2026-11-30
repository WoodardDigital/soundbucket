/**
 * The on-disk block cache for Drive playback (PHASE6-SPEC 6a.8 point 4).
 *
 * Files are cached in aligned blocks under `<dir>/<libraryId>/<fileId>-<md5>/<blockIndex>` (mode 0600,
 * directories 0700; the md5 in the path means a changed file never mixes versions). Writes go to a
 * temp name and are renamed, so a crash never leaves a short block. LRU by last access; the size is
 * accounted in memory (rebuilt at startup) and the cap holds under concurrency because space is
 * reserved synchronously before a write starts. A block that cannot fit is simply not stored.
 */
import {
  createReadStream,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  rmSync,
  statSync,
} from "node:fs";
import { rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Readable } from "node:stream";

export const BLOCK_BYTES = 4 * 1024 * 1024;

export interface BlockId {
  libraryId: string;
  fileId: string;
  md5: string;
  index: number;
}

export interface BlockCacheOptions {
  dir: string;
  maxBytes: number;
  /** Blocks are this big except the last of a file. */
  blockBytes?: number;
  onEvict?: () => void;
}

interface Entry {
  path: string;
  size: number;
  libraryId: string;
  fileId: string;
  lastUsed: number;
}

/** Path-safe component: Drive ids and md5 hex are, but never trust a name that reaches the disk. */
const safe = (s: string): string => s.replace(/[^A-Za-z0-9_-]/g, "_");

export class BlockCache {
  readonly blockBytes: number;
  private readonly entries = new Map<string, Entry>(); // insertion order = LRU order (oldest first)
  private used = 0;
  private tmpSeq = 0;
  private readonly pending = new Set<string>();
  /** Bumped by every purge of a library: a `put` that began before it must not land afterwards. */
  private readonly purgeGen = new Map<string, number>();

  constructor(private readonly o: BlockCacheOptions) {
    this.blockBytes = o.blockBytes ?? BLOCK_BYTES;
    if (this.enabled) {
      mkdirSync(o.dir, { recursive: true, mode: 0o700 });
      this.rebuild();
    }
  }

  get enabled(): boolean {
    return this.o.maxBytes > 0;
  }

  get bytes(): number {
    return this.used;
  }

  get blocks(): number {
    return this.entries.size;
  }

  private idOf(b: BlockId): string {
    return `${safe(b.libraryId)}/${safe(b.fileId)}-${safe(b.md5)}/${b.index}`;
  }

  /** Scan the directory once at startup to rebuild the size accounting; stray temp files are removed. */
  private rebuild(): void {
    const found: { id: string; e: Entry; mtime: number }[] = [];
    for (const lib of safeReaddir(this.o.dir)) {
      for (const fileDir of safeReaddir(join(this.o.dir, lib))) {
        const dash = fileDir.lastIndexOf("-");
        if (dash <= 0) continue;
        for (const name of safeReaddir(join(this.o.dir, lib, fileDir))) {
          const path = join(this.o.dir, lib, fileDir, name);
          if (!/^\d+$/.test(name)) {
            void rm(path, { force: true });
            continue;
          }
          try {
            const st = statSync(path);
            found.push({
              id: `${lib}/${fileDir}/${name}`,
              mtime: st.atimeMs,
              e: {
                path,
                size: st.size,
                libraryId: lib,
                fileId: fileDir.slice(0, dash),
                lastUsed: st.atimeMs,
              },
            });
          } catch {
            // vanished
          }
        }
      }
    }
    found.sort((a, b) => a.mtime - b.mtime);
    for (const f of found) {
      this.entries.set(f.id, f.e);
      this.used += f.e.size;
    }
    this.evictTo(this.o.maxBytes);
  }

  private drop(id: string, e: Entry): void {
    this.entries.delete(id);
    this.used -= e.size;
    void rm(e.path, { force: true });
  }

  private evictTo(limit: number, skip?: string): boolean {
    for (const [id, e] of this.entries) {
      if (this.used <= limit) return true;
      if (id === skip) continue;
      this.drop(id, e);
      this.o.onEvict?.();
    }
    return this.used <= limit;
  }

  has(b: BlockId): boolean {
    return this.enabled && this.entries.has(this.idOf(b));
  }

  /** Read stream over `[start, end]` (inclusive, inside the block), or null on a miss. Touches the LRU. */
  open(b: BlockId, start: number, end: number): Readable | null {
    if (!this.enabled) return null;
    const id = this.idOf(b);
    const e = this.entries.get(id);
    if (!e) return null;
    this.entries.delete(id);
    this.entries.set(id, e);
    e.lastUsed = Date.now();
    // Opened eagerly: an eviction that unlinks the file afterwards cannot cut a response in progress,
    // because the descriptor keeps the inode alive until the stream closes.
    let fd: number;
    try {
      fd = openSync(e.path, "r");
    } catch {
      this.entries.delete(id);
      this.used -= e.size;
      return null;
    }
    // autoClose: the stream owns the descriptor from here and closes it exactly once, on end, error
    // or destroy. Never close it again ourselves: by then the number may belong to another file or
    // socket, and closing that behind libuv's back aborts the process (uv__io_poll EEXIST assert).
    return createReadStream(e.path, { fd, start, end, autoClose: true });
  }

  /** Size of a cached block, or null. */
  sizeOf(b: BlockId): number | null {
    return this.entries.get(this.idOf(b))?.size ?? null;
  }

  /**
   * Store a complete block. Returns false when it does not fit (the caller keeps streaming), when the
   * cache is off, or when the same block is already being written. Space is reserved before the write
   * so the cap holds under concurrency.
   */
  async put(b: BlockId, data: Buffer): Promise<boolean> {
    if (!this.enabled || data.length === 0 || data.length > this.o.maxBytes) return false;
    const id = this.idOf(b);
    if (this.entries.has(id) || this.pending.has(id)) return false;
    if (!this.evictTo(this.o.maxBytes - data.length)) return false;
    this.pending.add(id);
    this.used += data.length; // reserve
    const libKey = safe(b.libraryId);
    const gen = this.purgeGen.get(libKey) ?? 0;
    const dir = join(this.o.dir, safe(b.libraryId), `${safe(b.fileId)}-${safe(b.md5)}`);
    const path = join(dir, String(b.index));
    const tmp = `${path}.tmp-${process.pid}-${this.tmpSeq++}`;
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      await writeFile(tmp, data, { mode: 0o600 });
      await rename(tmp, path);
      if ((this.purgeGen.get(libKey) ?? 0) !== gen) {
        // The library was purged (disconnect, delete) while this block was being written.
        this.used -= data.length;
        await rm(path, { force: true });
        return false;
      }
      this.entries.set(id, {
        path,
        size: data.length,
        libraryId: safe(b.libraryId),
        fileId: safe(b.fileId),
        lastUsed: Date.now(),
      });
      return true;
    } catch {
      this.used -= data.length;
      await rm(tmp, { force: true });
      return false;
    } finally {
      this.pending.delete(id);
    }
  }

  /** Drop every block of a library (disconnect, library delete). */
  purgeLibrary(libraryId: string): void {
    const lib = safe(libraryId);
    this.purgeGen.set(lib, (this.purgeGen.get(lib) ?? 0) + 1);
    for (const [id, e] of [...this.entries]) {
      if (e.libraryId !== lib) continue;
      this.entries.delete(id);
      this.used -= e.size;
    }
    // Synchronous: a disconnect must not return while the library's blocks are still on disk.
    rmSync(join(this.o.dir, lib), { recursive: true, force: true });
  }

  /** Drop every block of one file (any version). */
  purgeFile(libraryId: string, fileId: string): void {
    const lib = safe(libraryId);
    const f = safe(fileId);
    this.purgeGen.set(lib, (this.purgeGen.get(lib) ?? 0) + 1);
    for (const [id, e] of [...this.entries]) {
      if (e.libraryId === lib && e.fileId === f) {
        this.entries.delete(id);
        this.used -= e.size;
        void rm(e.path, { force: true });
      }
    }
  }

  /** Whether the on-disk directory of a library exists (tests). */
  libraryDirExists(libraryId: string): boolean {
    return existsSync(join(this.o.dir, safe(libraryId)));
  }
}

function safeReaddir(p: string): string[] {
  try {
    return readdirSync(p);
  } catch {
    return [];
  }
}
