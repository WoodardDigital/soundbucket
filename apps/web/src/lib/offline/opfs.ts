/**
 * Origin Private File System helpers. Layout: `books/<itemId>/<fileId>`, `.part` while downloading.
 * Framework-free: imported by the page and by the service worker.
 */

export interface WritableLike {
  write(
    data: BufferSource | Blob | { type: "write"; data: unknown; position?: number },
  ): Promise<void>;
  seek?(position: number): Promise<void>;
  close(): Promise<void>;
  abort?(reason?: unknown): Promise<void>;
}

export interface FileHandleLike {
  getFile(): Promise<File>;
  createWritable(opts?: { keepExistingData?: boolean }): Promise<WritableLike>;
  move?(name: string): Promise<void>;
}

export interface DirHandleLike {
  getDirectoryHandle(name: string, opts?: { create?: boolean }): Promise<DirHandleLike>;
  getFileHandle(name: string, opts?: { create?: boolean }): Promise<FileHandleLike>;
  removeEntry(name: string, opts?: { recursive?: boolean }): Promise<void>;
  keys?(): AsyncIterable<string>;
}

export type RootProvider = () => Promise<DirHandleLike>;

let rootProvider: RootProvider = async () =>
  (await navigator.storage.getDirectory()) as unknown as DirHandleLike;

/** Test hook: swap in an in-memory fake. */
export function setRootProvider(p: RootProvider | null): void {
  rootProvider =
    p ?? (async () => (await navigator.storage.getDirectory()) as unknown as DirHandleLike);
}

export function opfsSupported(): boolean {
  return typeof navigator !== "undefined" && !!navigator.storage?.getDirectory;
}

/**
 * Whether this browser can write downloaded files from the page. Writes use
 * `FileSystemFileHandle.createWritable`, which Safari only gained in Safari 26 (iOS 26); older iPhones
 * can read OPFS but not write it this way.
 */
export function canSaveFiles(): boolean {
  return (
    opfsSupported() &&
    typeof FileSystemFileHandle !== "undefined" &&
    "createWritable" in FileSystemFileHandle.prototype
  );
}

export const UNSUPPORTED_MESSAGE =
  "This browser can't save downloads. On iPhone, update to iOS 26 or later.";

async function booksDir(create: boolean): Promise<DirHandleLike | null> {
  const root = await rootProvider();
  try {
    return await root.getDirectoryHandle("books", { create });
  } catch {
    return null;
  }
}

async function itemDir(itemId: string, create: boolean): Promise<DirHandleLike | null> {
  const books = await booksDir(create);
  if (!books) return null;
  try {
    return await books.getDirectoryHandle(itemId, { create });
  } catch {
    return null;
  }
}

export const partName = (fileId: string) => `${fileId}.part`;

/** Size in bytes of an existing file, or null. */
export async function fileSize(itemId: string, name: string): Promise<number | null> {
  const dir = await itemDir(itemId, false);
  if (!dir) return null;
  try {
    return (await (await dir.getFileHandle(name)).getFile()).size;
  } catch {
    return null;
  }
}

export async function getFile(itemId: string, fileId: string): Promise<File | null> {
  const dir = await itemDir(itemId, false);
  if (!dir) return null;
  try {
    return await (await dir.getFileHandle(fileId)).getFile();
  } catch {
    return null;
  }
}

/** Open the `.part` file for writing. `append` keeps existing bytes and seeks to the end. */
export async function openPartWritable(
  itemId: string,
  fileId: string,
  append: boolean,
): Promise<{ writable: WritableLike; offset: number }> {
  const dir = (await itemDir(itemId, true)) as DirHandleLike;
  const handle = await dir.getFileHandle(partName(fileId), { create: true });
  const offset = append ? (await handle.getFile()).size : 0;
  const writable = await handle.createWritable({ keepExistingData: append });
  if (append && offset > 0 && writable.seek) await writable.seek(offset);
  return { writable, offset };
}

/** Delete a `.part` file (ignore a missing one). */
export async function removePart(itemId: string, fileId: string): Promise<void> {
  const dir = await itemDir(itemId, false);
  if (!dir) return;
  try {
    await dir.removeEntry(partName(fileId));
  } catch {
    // already gone
  }
}

/** Rename `<fileId>.part` to `<fileId>`: `move()` if supported, else copy then delete. */
export async function finalizePart(itemId: string, fileId: string): Promise<void> {
  const dir = (await itemDir(itemId, true)) as DirHandleLike;
  const part = await dir.getFileHandle(partName(fileId));
  if (typeof part.move === "function") {
    try {
      await part.move(fileId);
      return;
    } catch {
      // fall through to copy
    }
  }
  const src = await part.getFile();
  const dest = await dir.getFileHandle(fileId, { create: true });
  const w = await dest.createWritable();
  await w.write(src);
  await w.close();
  await dir.removeEntry(partName(fileId));
}

export async function removeFile(itemId: string, fileId: string): Promise<void> {
  const dir = await itemDir(itemId, false);
  if (!dir) return;
  for (const name of [fileId, partName(fileId)]) {
    try {
      await dir.removeEntry(name);
    } catch {
      // missing
    }
  }
}

/** Remove the whole item directory. */
export async function removeItemDir(itemId: string): Promise<void> {
  const books = await booksDir(false);
  if (!books) return;
  try {
    await books.removeEntry(itemId, { recursive: true });
  } catch {
    // missing
  }
}

export async function removeAllBooks(): Promise<void> {
  const root = await rootProvider();
  try {
    await root.removeEntry("books", { recursive: true });
  } catch {
    // missing
  }
}

export function isQuotaError(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "name" in err &&
    (err as { name: string }).name === "QuotaExceededError"
  );
}

// ---- shared music tracks: `tracks/<trackId>` ---------------------------------------------------------
// Tracks are stored once and shared by every album and playlist download that contains them. The key is
// the track id (stable across rescans and re-links); `.part` while downloading.

async function tracksDir(create: boolean): Promise<DirHandleLike | null> {
  const root = await rootProvider();
  try {
    return await root.getDirectoryHandle("tracks", { create });
  } catch {
    return null;
  }
}

export async function trackFile(trackId: string): Promise<File | null> {
  const dir = await tracksDir(false);
  if (!dir) return null;
  try {
    return await (await dir.getFileHandle(trackId)).getFile();
  } catch {
    return null;
  }
}

/** Size of the `.part` file of a track, or 0. */
export async function trackPartSize(trackId: string): Promise<number> {
  const dir = await tracksDir(false);
  if (!dir) return 0;
  try {
    return (await (await dir.getFileHandle(partName(trackId))).getFile()).size;
  } catch {
    return 0;
  }
}

export async function openTrackPart(
  trackId: string,
  append: boolean,
): Promise<{ writable: WritableLike; offset: number }> {
  const dir = (await tracksDir(true)) as DirHandleLike;
  const handle = await dir.getFileHandle(partName(trackId), { create: true });
  const offset = append ? (await handle.getFile()).size : 0;
  const writable = await handle.createWritable({ keepExistingData: append });
  if (append && offset > 0 && writable.seek) await writable.seek(offset);
  return { writable, offset };
}

export async function removeTrackPart(trackId: string): Promise<void> {
  const dir = await tracksDir(false);
  if (!dir) return;
  try {
    await dir.removeEntry(partName(trackId));
  } catch {
    // already gone
  }
}

export async function finalizeTrackPart(trackId: string): Promise<void> {
  const dir = (await tracksDir(true)) as DirHandleLike;
  const part = await dir.getFileHandle(partName(trackId));
  if (typeof part.move === "function") {
    try {
      await part.move(trackId);
      return;
    } catch {
      // fall through to copy
    }
  }
  const src = await part.getFile();
  const dest = await dir.getFileHandle(trackId, { create: true });
  const w = await dest.createWritable();
  await w.write(src);
  await w.close();
  await dir.removeEntry(partName(trackId));
}

/** Delete a finished track file and any `.part`. */
export async function removeTrack(trackId: string): Promise<void> {
  const dir = await tracksDir(false);
  if (!dir) return;
  for (const name of [trackId, partName(trackId)]) {
    try {
      await dir.removeEntry(name);
    } catch {
      // missing
    }
  }
}

export async function removeAllTracks(): Promise<void> {
  const root = await rootProvider();
  try {
    await root.removeEntry("tracks", { recursive: true });
  } catch {
    // missing
  }
}

/** Ids of the finished track files on disk (no `.part`). Empty when enumeration is unsupported. */
export async function listTrackIds(): Promise<string[]> {
  const dir = await tracksDir(false);
  if (!dir?.keys) return [];
  const out: string[] = [];
  for await (const name of dir.keys()) if (!name.endsWith(".part")) out.push(name);
  return out;
}

// ---- podcast episodes: `episodes/<episodeId>` ---------------------------------------------------------
// One file per episode, `.part` while downloading, renamed when complete.

async function episodesDir(create: boolean): Promise<DirHandleLike | null> {
  const root = await rootProvider();
  try {
    return await root.getDirectoryHandle("episodes", { create });
  } catch {
    return null;
  }
}

export async function episodeFile(episodeId: string): Promise<File | null> {
  const dir = await episodesDir(false);
  if (!dir) return null;
  try {
    return await (await dir.getFileHandle(episodeId)).getFile();
  } catch {
    return null;
  }
}

/** Size of the `.part` file of an episode, or 0. */
export async function episodePartSize(episodeId: string): Promise<number> {
  const dir = await episodesDir(false);
  if (!dir) return 0;
  try {
    return (await (await dir.getFileHandle(partName(episodeId))).getFile()).size;
  } catch {
    return 0;
  }
}

export async function openEpisodePart(
  episodeId: string,
  append: boolean,
): Promise<{ writable: WritableLike; offset: number }> {
  const dir = (await episodesDir(true)) as DirHandleLike;
  const handle = await dir.getFileHandle(partName(episodeId), { create: true });
  const offset = append ? (await handle.getFile()).size : 0;
  const writable = await handle.createWritable({ keepExistingData: append });
  if (append && offset > 0 && writable.seek) await writable.seek(offset);
  return { writable, offset };
}

export async function removeEpisodePart(episodeId: string): Promise<void> {
  const dir = await episodesDir(false);
  if (!dir) return;
  try {
    await dir.removeEntry(partName(episodeId));
  } catch {
    // already gone
  }
}

export async function finalizeEpisodePart(episodeId: string): Promise<void> {
  const dir = (await episodesDir(true)) as DirHandleLike;
  const part = await dir.getFileHandle(partName(episodeId));
  if (typeof part.move === "function") {
    try {
      await part.move(episodeId);
      return;
    } catch {
      // fall through to copy
    }
  }
  const src = await part.getFile();
  const dest = await dir.getFileHandle(episodeId, { create: true });
  const w = await dest.createWritable();
  await w.write(src);
  await w.close();
  await dir.removeEntry(partName(episodeId));
}

/** Delete a finished episode file and any `.part`. */
export async function removeEpisode(episodeId: string): Promise<void> {
  const dir = await episodesDir(false);
  if (!dir) return;
  for (const name of [episodeId, partName(episodeId)]) {
    try {
      await dir.removeEntry(name);
    } catch {
      // missing
    }
  }
}

export async function removeAllEpisodes(): Promise<void> {
  const root = await rootProvider();
  try {
    await root.removeEntry("episodes", { recursive: true });
  } catch {
    // missing
  }
}
