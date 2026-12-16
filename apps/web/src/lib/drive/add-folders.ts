/**
 * Pure logic for "Add folders": several Drive libraries from the subfolders of one folder, on a
 * connection that is already signed in. No state lives here; the page holds it.
 */
import type { CreateLibraryRequest } from "@soundbucket/api";
import { serverFileScope } from "$lib/drive/wizard";

/** What a row becomes. `sermons` is a book library with the sermons layout. */
export type RowKind = "music" | "audiobooks" | "sermons" | "podcast";

export const ROW_KIND_LABEL: Record<RowKind, string> = {
  music: "Music",
  audiobooks: "Audiobooks",
  sermons: "Sermons",
  podcast: "Podcasts",
};

/**
 * The kinds a row may be. Podcasts save new episodes into the folder, so a read-only connection
 * (`scopeLevel` "read") or a read-only server cannot have them; the server still checks the folder itself per row.
 */
export function rowKindOptions(
  conn: { scopeLevel: string },
  serverReadOnly = false,
): { value: RowKind; label: string }[] {
  const kinds: RowKind[] = ["music", "audiobooks", "sermons"];
  if (conn.scopeLevel !== "read" && !serverReadOnly) kinds.push("podcast");
  return kinds.map((value) => ({ value, label: ROW_KIND_LABEL[value] }));
}

/** Pre-fill the type from a folder's name. Unknown names are left unchecked, as Audiobooks. */
export function guessKind(folderName: string): { kind: RowKind; known: boolean } {
  const n = folderName
    .toLowerCase()
    .replace(/[_\-.]+/g, " ")
    .trim();
  const has = (re: RegExp) => re.test(n);
  if (has(/\bsermons?\b|\bpreaching\b|\bmessages?\b/)) return { kind: "sermons", known: true };
  if (has(/\bpodcasts?\b/)) return { kind: "podcast", known: true };
  if (has(/\baudio ?books?\b|\bbooks?\b/)) return { kind: "audiobooks", known: true };
  if (has(/\bmusic\b/)) return { kind: "music", known: true };
  return { kind: "audiobooks", known: false };
}

export type AddRow = {
  /** The Drive folder id. */
  id: string;
  folderName: string;
  /** Already the root of a Drive library on this server: shown, never selectable. */
  alreadyLibrary: boolean;
  include: boolean;
  name: string;
  kind: RowKind;
  /** Set when the pre-filled name was taken and was changed. */
  nameNote: string | null;
  /** The server's (or the form's) message for this row. */
  error: string | null;
  /** The id of the library once it was created. */
  createdId: string | null;
};

/**
 * The name to pre-fill: the folder name, or "<folder> (<top folder>)" when that is taken, then a
 * numbered form if even that is taken.
 */
export function defaultName(
  folderName: string,
  topName: string,
  taken: ReadonlySet<string>,
): { name: string; note: string | null } {
  const base = folderName.trim().slice(0, 100);
  if (!taken.has(base)) return { name: base, note: null };
  const withTop = `${base} (${topName.trim()})`.slice(0, 100);
  let name = withTop;
  for (let i = 2; taken.has(name) && i < 100; i++) name = `${withTop.slice(0, 94)} ${i}`;
  return {
    name,
    note: `A library named "${base}" already exists, so this one was named differently.`,
  };
}

/** Rows for the subfolders of the chosen top folder. */
export function buildRows(args: {
  entries: { id: string; name: string }[];
  topName: string;
  /** Drive folder ids already used as a library root on this server (from the connection). */
  usedRootIds: ReadonlySet<string>;
  /** Names of every library the user can see. */
  takenNames: ReadonlySet<string>;
}): AddRow[] {
  const taken = new Set(args.takenNames);
  return args.entries.map((e) => {
    const guess = guessKind(e.name);
    const { name, note } = defaultName(e.name, args.topName, taken);
    const used = args.usedRootIds.has(e.id);
    // Names handed out to earlier rows count as taken for the later ones.
    if (!used) taken.add(name);
    return {
      id: e.id,
      folderName: e.name,
      alreadyLibrary: used,
      include: !used && guess.known,
      name,
      kind: guess.kind,
      nameNote: note,
      error: null,
      createdId: null,
    };
  });
}

/** Rows that Create would send. */
export const selectedRows = (rows: AddRow[]): AddRow[] =>
  rows.filter((r) => r.include && !r.alreadyLibrary && r.createdId === null);

/** Form-side name problems for the rows to create: empty, too long, or used twice in this form. */
export function nameProblems(rows: AddRow[], takenNames: ReadonlySet<string>): Map<string, string> {
  const out = new Map<string, string>();
  const sel = selectedRows(rows);
  const seen = new Map<string, number>();
  for (const r of sel) seen.set(r.name.trim(), (seen.get(r.name.trim()) ?? 0) + 1);
  for (const r of sel) {
    const n = r.name.trim();
    if (n.length < 1 || n.length > 100)
      out.set(r.id, "Give the library a name (1 to 100 characters).");
    else if (takenNames.has(n)) out.set(r.id, "A library with this name already exists.");
    else if ((seen.get(n) ?? 0) > 1) out.set(r.id, "Two of these libraries have the same name.");
  }
  return out;
}

/** The `POST /api/libraries` body for one row. */
export function createRequest(row: AddRow, connectionId: string): CreateLibraryRequest {
  return {
    name: row.name.trim(),
    kind:
      row.kind === "music"
        ? "music"
        : row.kind === "podcast"
          ? "podcast"
          : row.kind === "sermons"
            ? "sermon"
            : "book",
    source: { type: "gdrive", connectionId, folder: row.id },
  };
}

/** Why "Add folders" cannot list subfolders, or null when it can. */
export function addFoldersBlock(conn: {
  mode: string;
  scopeLevel: string;
  status: string;
}): "needs_reconnect" | "file_scope" | null {
  if (conn.status !== "connected") return "needs_reconnect";
  if (serverFileScope(conn.mode as "byo" | "service_account" | "server", conn.scopeLevel)) {
    return "file_scope";
  }
  return null;
}
