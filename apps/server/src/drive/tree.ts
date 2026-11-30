/**
 * The Drive node cache as keys (PHASE6-SPEC 6a.5). Pure: a set of node rows and a root id in, the
 * library-relative key of every file out. Drive allows duplicate names in one folder and names with
 * `/`; both are made deterministic here so a scan sees stable keys.
 */
import { AUDIO_EXTENSIONS, IMAGE_EXTENSIONS, MUSIC_AUDIO_EXTENSIONS } from "../scan/keys.js";

export const FOLDER_MIME = "application/vnd.google-apps.folder";
export const STAGING_NAME = ".soundbucket-incoming";

export interface NodeRow {
  fileId: string;
  parentId: string | null;
  name: string;
  mime: string;
  size: number | null;
  md5: string | null;
  modified: number | null;
  created: number | null;
  trashed: boolean;
}

const KNOWN_EXTENSIONS = new Set([
  ...AUDIO_EXTENSIONS,
  ...MUSIC_AUDIO_EXTENSIONS,
  ...IMAGE_EXTENSIONS,
]);

export const isFolder = (n: Pick<NodeRow, "mime">): boolean => n.mime === FOLDER_MIME;

/** Extension in lower case, `""` when there is none. */
export function extOf(name: string): string {
  const i = name.lastIndexOf(".");
  return i <= 0 ? "" : name.slice(i).toLowerCase();
}

/** Audio and cover image files the scanner knows (by name, as for S3). Shortcuts and Google docs are not. */
export function isIndexable(n: Pick<NodeRow, "mime" | "name">): boolean {
  if (n.mime.startsWith("application/vnd.google-apps.")) return false;
  return KNOWN_EXTENSIONS.has(extOf(n.name));
}

/** What the cache keeps: folders and indexable files. */
export const isCacheable = (n: Pick<NodeRow, "mime" | "name">): boolean =>
  isFolder(n) || isIndexable(n);

/** Path-segment hygiene: `/` becomes `_`, control characters go, edges are trimmed, never empty. */
export function segmentOf(name: string): string {
  const printable = Array.from(name.replace(/\//g, "_"))
    .filter((ch) => {
      const c = ch.codePointAt(0) as number;
      return c > 31 && c !== 127;
    })
    .join("");
  const cleaned = printable.trim();
  if (cleaned === "." || cleaned === "..") return `_${cleaned}`;
  return cleaned === "" ? "_" : cleaned;
}

function withSuffix(seg: string, id: string, folder: boolean, len = 6): string {
  const tag = ` [${id.slice(0, len)}]`;
  if (folder) return `${seg}${tag}`;
  const e = extOf(seg);
  return e ? `${seg.slice(0, seg.length - e.length)}${tag}${e}` : `${seg}${tag}`;
}

/**
 * Segment of each child of one folder. Equal names (after hygiene) keep the plain name for the oldest
 * `created` (then the lowest id); the others become `name [<first 6 of id>].ext`.
 */
export function childSegments(children: readonly NodeRow[]): Map<string, string> {
  const groups = new Map<string, NodeRow[]>();
  for (const c of children) {
    const seg = segmentOf(c.name);
    const g = groups.get(seg);
    if (g) g.push(c);
    else groups.set(seg, [c]);
  }
  const out = new Map<string, string>();
  const taken = new Set<string>();
  for (const [seg, g] of groups) {
    g.sort((a, b) => (a.created ?? 0) - (b.created ?? 0) || (a.fileId < b.fileId ? -1 : 1));
    g.forEach((n, i) => {
      let s = i === 0 ? seg : withSuffix(seg, n.fileId, isFolder(n));
      // A suffixed name can still collide with a real sibling; widen the id slice until it does not.
      for (let k = 7; taken.has(s) && k <= n.fileId.length; k++) {
        s = withSuffix(seg, n.fileId, isFolder(n), k);
      }
      taken.add(s);
      out.set(n.fileId, s);
    });
  }
  return out;
}

export interface TreeFile {
  key: string;
  node: NodeRow;
}

/** An in-memory view of one library's tree. Cycles and nodes that do not reach the root are ignored. */
export class DriveTree {
  /** Library-relative key (`Artist/Album/01.mp3`) to the file node. */
  readonly files = new Map<string, NodeRow>();
  /** Library-relative folder path (`Artist/Album/`) to its node id. Root is `""`. */
  readonly folders = new Map<string, string>();
  private readonly pathById = new Map<string, string>();

  constructor(
    readonly rootId: string,
    rows: Iterable<NodeRow>,
  ) {
    const byParent = new Map<string, NodeRow[]>();
    for (const n of rows) {
      if (n.trashed || n.parentId === null || n.fileId === rootId) continue;
      const l = byParent.get(n.parentId);
      if (l) l.push(n);
      else byParent.set(n.parentId, [n]);
    }
    const seen = new Set<string>([rootId]);
    const walk = (folderId: string, path: string) => {
      this.folders.set(path, folderId);
      const kids = (byParent.get(folderId) ?? []).filter(
        (k) => !(k.name === STAGING_NAME && path === ""),
      );
      const segs = childSegments(kids);
      for (const k of kids) {
        if (seen.has(k.fileId)) continue; // cycle or a second path to the same node
        seen.add(k.fileId);
        const seg = segs.get(k.fileId) as string;
        if (isFolder(k)) {
          const p = `${path}${seg}/`;
          this.pathById.set(k.fileId, p);
          walk(k.fileId, p);
        } else if (isIndexable(k)) {
          const key = `${path}${seg}`;
          this.pathById.set(k.fileId, key);
          this.files.set(key, k);
        }
      }
    };
    this.pathById.set(rootId, "");
    walk(rootId, "");
  }

  /** Library-relative key (file) or folder path of a node id, or undefined when it is not in the tree. */
  pathOf(fileId: string): string | undefined {
    return this.pathById.get(fileId);
  }

  /** Immediate sub-folder paths of `folder` (`""` or ending `/`). */
  subfolders(folder: string): string[] {
    const out: string[] = [];
    for (const p of this.folders.keys()) {
      if (p === "" || !p.startsWith(folder) || p === folder) continue;
      const rest = p.slice(folder.length);
      if (rest.indexOf("/") === rest.length - 1) out.push(p);
    }
    return out.sort();
  }
}

/**
 * Scope folders for a refresh: the folder of every key that was added, removed or changed between two
 * trees (old and new locations of a moved folder both appear). `"full"` when a file sits at the root
 * (a scope needs a folder) or any change touched the root itself.
 */
export function scopesBetween(before: DriveTree, after: DriveTree): string[] | "full" {
  const scopes = new Set<string>();
  const dir = (key: string) => key.slice(0, key.lastIndexOf("/") + 1);
  const note = (key: string): boolean => {
    const d = dir(key);
    if (d === "") return false;
    scopes.add(d);
    return true;
  };
  const differs = (a: NodeRow, b: NodeRow) =>
    a.fileId !== b.fileId || a.md5 !== b.md5 || a.size !== b.size || a.modified !== b.modified;
  for (const [key, n] of before.files) {
    const m = after.files.get(key);
    if ((!m || differs(n, m)) && !note(key)) return "full";
  }
  for (const [key, n] of after.files) {
    const m = before.files.get(key);
    if ((!m || differs(n, m)) && !note(key)) return "full";
  }
  // Folders that appeared or disappeared (an empty folder renamed) change nothing the scanner sees.
  return [...scopes].sort();
}
