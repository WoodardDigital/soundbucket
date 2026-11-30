import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { createZstdCompress, createZstdDecompress } from "node:zlib";

export async function sha256File(path: string): Promise<string> {
  const hash = createHash("sha256");
  await pipeline(createReadStream(path), hash);
  return hash.digest("hex");
}

export async function compressFile(src: string, dest: string): Promise<void> {
  await pipeline(createReadStream(src), createZstdCompress(), createWriteStream(dest));
}

export async function decompressFile(src: string, dest: string): Promise<void> {
  await pipeline(createReadStream(src), createZstdDecompress(), createWriteStream(dest));
}

/** Filesystem-safe UTC timestamp, e.g. `2026-01-02T03-04-05-678Z`. */
export function fileTimestamp(date: Date = new Date()): string {
  return date.toISOString().replace(/[:.]/g, "-");
}

/** Remove files, ignoring any errors (cleanup helper). */
export async function removeQuietly(...paths: string[]): Promise<void> {
  await Promise.all(paths.map((p) => rm(p, { force: true, recursive: true }).catch(() => {})));
}

/** Remove everything inside `dir` (leftovers of work interrupted by a crash or kill). */
export async function emptyDir(dir: string): Promise<string[]> {
  const names = await readdir(dir).catch(() => [] as string[]);
  await removeQuietly(...names.map((n) => join(dir, n)));
  return names;
}
