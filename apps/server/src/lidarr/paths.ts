import { randomBytes } from "node:crypto";

/**
 * Map the paths Lidarr reports (as Lidarr sees them, under `SB_LIDARR_ROOT_FOLDER`) to
 * library-relative folder prefixes for a targeted scan (PHASE7-SPEC 7a.6). Pure.
 *
 * Paths are used literally (they become S3 keys): `%2e%2e` is just a folder name, `..` segments
 * are refused. A path outside the root, or with a `..` segment, is dropped.
 */
export interface MappedPaths {
  /** Folder prefixes, each ending `/`, unique. */
  folders: string[];
  /** A path sat directly in the root (no folder to scope to): scan the whole library. */
  wholeLibrary: boolean;
  /** One short reason per ignored path. */
  ignored: string[];
}

export function mapLidarrPaths(
  rootFolder: string,
  entries: { path: string; kind: "file" | "folder" }[],
  /** Where Lidarr's root folder sits inside the library: "" (the library root) or "Sub/Dir/". */
  librarySubfolder = "",
): MappedPaths {
  const root = rootFolder.replace(/\/+$/, "");
  const out: MappedPaths = { folders: [], wholeLibrary: false, ignored: [] };
  const seen = new Set<string>();
  for (const { path, kind } of entries) {
    const norm = path.replaceAll("\\", "/");
    if (root !== "" && norm !== root && !norm.startsWith(`${root}/`)) {
      out.ignored.push("outside the root folder");
      continue;
    }
    // biome-ignore lint/suspicious/noControlCharactersInRegex: refusing control characters on purpose
    if (/[\u0000-\u001f]/.test(norm)) {
      out.ignored.push("control characters in path");
      continue;
    }
    const segments = norm
      .slice(root.length)
      .split("/")
      .filter((s) => s !== "" && s !== ".");
    if (segments.includes("..")) {
      out.ignored.push("relative segment in path");
      continue;
    }
    // A file's folder is its parent; a folder (artist path) is itself.
    const dir = kind === "file" ? segments.slice(0, -1) : segments;
    if (dir.length === 0) {
      // A path directly in the root: scope to the root's own folder when it is a subfolder.
      if (librarySubfolder === "") {
        out.wholeLibrary = true;
        continue;
      }
    }
    const folder = `${librarySubfolder}${dir.length > 0 ? `${dir.join("/")}/` : ""}`;
    if (!seen.has(folder)) {
      seen.add(folder);
      out.folders.push(folder);
    }
  }
  return out;
}

let lastTime = 0;
let lastRandom = Buffer.alloc(10);
const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** A monotonic ULID (26 chars, sortable by creation time). */
export function ulid(now: number = Date.now()): string {
  let time = Math.max(now, lastTime);
  if (time === lastTime) {
    // Same millisecond: increment the random part so ids stay strictly increasing.
    for (let i = lastRandom.length - 1; i >= 0; i--) {
      const b = lastRandom[i] as number;
      if (b === 255) {
        lastRandom[i] = 0;
        continue;
      }
      lastRandom[i] = b + 1;
      break;
    }
  } else {
    lastRandom = randomBytes(10);
  }
  lastTime = time;
  let t = "";
  for (let i = 0; i < 10; i++) {
    t = CROCKFORD[time % 32] + t;
    time = Math.floor(time / 32);
  }
  let bits = 0n;
  for (const b of lastRandom) bits = (bits << 8n) | BigInt(b);
  let r = "";
  for (let i = 0; i < 16; i++) {
    r = CROCKFORD[Number(bits & 31n)] + r;
    bits >>= 5n;
  }
  return t + r;
}
