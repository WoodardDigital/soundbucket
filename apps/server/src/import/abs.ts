import { randomUUID } from "node:crypto";
import Database from "better-sqlite3";
import { and, eq, sql } from "drizzle-orm";
import { type Db, immediate } from "../db/client.js";
import { items, libraries, podcastFollows, podcasts, progress } from "../db/schema.js";
import { VISIBLE } from "../items/visibility.js";
import { feedUrlHash, normaliseFeedUrl, sortTitleOf, sourceKeyOf } from "../podcasts/env.js";
import { checkUrlSyntax, hostForLog } from "../podcasts/ssrf.js";
import { decideProgress } from "../progress/lww.js";
import { createProgressService } from "../progress/service.js";
import { foldDiacritics } from "../scan/metadata.js";

/** A problem the operator has to fix before anything is read (exit 1) or a schema mismatch (exit 2). */
export class AbsImportError extends Error {
  constructor(
    readonly kind: "precondition" | "schema",
    message: string,
  ) {
    super(message);
    this.name = "AbsImportError";
  }
}

export interface AbsImportOptions {
  db: Db;
  absPath: string;
  /** SoundBucket library name or id. */
  library: string;
  /** ABS username -> SoundBucket username. */
  userMap: Map<string, string>;
  prefixStrip?: string;
  /** ABS library name or id; needed only when the ABS database has more than one book library. */
  absLibrary?: string;
  apply: boolean;
  now?: () => number;
  /** Called once per SoundBucket user after a successful apply (audit event). */
  onApplied?: (sbUserId: string, counts: Record<string, number>) => void;
  /** Resolve a SoundBucket username to its user id. */
  findUser: (username: string) => { id: string } | undefined;
}

export type MatchRule = "path" | "asin" | "isbn" | "title";

export interface BookRef {
  absPath: string;
  title: string;
}

export interface UserReport {
  absUser: string;
  sbUser: string;
  matched: Record<MatchRule, number>;
  ambiguous: BookRef[];
  unmatched: BookRef[];
  progress: {
    created: number;
    updated: number;
    skippedNewer: number;
    skippedEmpty: number;
    skippedBadDate: number;
  };
  bookmarks: { created: number; skipped: number };
  episodesSkipped: number;
}

export interface AbsImportReport {
  applied: boolean;
  library: string;
  users: UserReport[];
  /** ABS users that have progress but are not in `--user-map`. */
  unmappedUsers: { absUser: string; progressRows: number }[];
  totals: {
    matched: number;
    ambiguous: number;
    unmatched: number;
    progressCreated: number;
    progressUpdated: number;
    progressSkippedNewer: number;
    bookmarksCreated: number;
    bookmarksSkipped: number;
    episodesSkipped: number;
  };
}

// --- pure helpers -----------------------------------------------------------------------------

/** Lower-case, fold diacritics, drop punctuation and a leading the/a/an, collapse spaces. */
export function normalizeText(s: string): string {
  const t = foldDiacritics(s.toLowerCase())
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
  return t.replace(/^(?:the|a|an)\s+/, "").replace(/\s+/g, " ");
}

/** ABS relPath with `--prefix-strip` removed and leading/trailing slashes trimmed. */
export function normalizeRelPath(relPath: string, prefixStrip?: string): string {
  let p = relPath.replace(/\\/g, "/");
  if (prefixStrip) {
    const strip = prefixStrip.replace(/\\/g, "/");
    if (p.startsWith(strip)) p = p.slice(strip.length);
  }
  return p.replace(/^\/+|\/+$/g, "");
}

/** ABS stores epoch milliseconds or a date string (`2023-05-01 12:00:00.000 +00:00`). */
export function parseAbsDate(v: unknown): number | null {
  if (v === null || v === undefined || v === "") return null;
  if (typeof v === "number") return Number.isFinite(v) ? Math.round(v) : null;
  if (typeof v !== "string") return null;
  const s = v.trim();
  if (/^\d+(\.\d+)?$/.test(s)) return Math.round(Number(s));
  const iso = s
    .replace(/^(\d{4}-\d{2}-\d{2}) (\d)/, "$1T$2")
    .replace(/ ?([+-]\d{2}:?\d{2}|Z)$/, "$1");
  const withZone = /(?:Z|[+-]\d{2}:?\d{2})$/.test(iso) ? iso : `${iso}Z`;
  const t = Date.parse(withZone);
  return Number.isNaN(t) ? null : t;
}

export interface SbItem {
  id: string;
  rel: string;
  title: string;
  asin: string | null;
  isbn: string | null;
  author: string | null;
  durationMs: number;
}

export interface SbIndex {
  byPath: Map<string, SbItem>;
  byAsin: Map<string, SbItem[]>;
  byIsbn: Map<string, SbItem[]>;
  byTitle: Map<string, SbItem[]>;
}

export function buildIndex(items: SbItem[]): SbIndex {
  const idx: SbIndex = {
    byPath: new Map(),
    byAsin: new Map(),
    byIsbn: new Map(),
    byTitle: new Map(),
  };
  const push = (m: Map<string, SbItem[]>, k: string, it: SbItem) => {
    const l = m.get(k);
    if (l) l.push(it);
    else m.set(k, [it]);
  };
  for (const it of items) {
    idx.byPath.set(it.rel, it);
    if (it.asin) push(idx.byAsin, it.asin.toLowerCase(), it);
    if (it.isbn) push(idx.byIsbn, it.isbn.toLowerCase(), it);
    push(idx.byTitle, `${normalizeText(it.title)}|${normalizeText(it.author ?? "")}`, it);
  }
  return idx;
}

export interface AbsBook {
  relPath: string;
  title: string;
  asin: string | null;
  isbn: string | null;
  author: string | null;
}

export type MatchResult =
  | { status: "matched"; rule: MatchRule; item: SbItem }
  | { status: "ambiguous" }
  | { status: "unmatched" };

/** First hit wins: path, then ASIN, ISBN, then normalised title + first author. */
export function matchBook(book: AbsBook, idx: SbIndex, prefixStrip?: string): MatchResult {
  const byPath = idx.byPath.get(normalizeRelPath(book.relPath, prefixStrip));
  if (byPath) return { status: "matched", rule: "path", item: byPath };
  const tries: [MatchRule, SbItem[] | undefined][] = [
    ["asin", book.asin ? idx.byAsin.get(book.asin.trim().toLowerCase()) : undefined],
    ["isbn", book.isbn ? idx.byIsbn.get(book.isbn.trim().toLowerCase()) : undefined],
    ["title", idx.byTitle.get(`${normalizeText(book.title)}|${normalizeText(book.author ?? "")}`)],
  ];
  for (const [rule, found] of tries) {
    if (!found || found.length === 0) continue;
    if (found.length > 1) return { status: "ambiguous" };
    return { status: "matched", rule, item: found[0] as SbItem };
  }
  return { status: "unmatched" };
}

// --- reading the ABS database -----------------------------------------------------------------

interface TableSpec {
  table: string;
  columns: string[];
}

const REQUIRED: TableSpec[] = [
  { table: "users", columns: ["id", "username"] },
  { table: "libraryItems", columns: ["id", "libraryId", "mediaId", "mediaType", "relPath"] },
  { table: "books", columns: ["id", "title"] },
  {
    table: "mediaProgresses",
    columns: [
      "userId",
      "mediaItemId",
      "mediaItemType",
      "duration",
      "currentTime",
      "isFinished",
      "updatedAt",
    ],
  },
];

const columnsOf = (abs: Database.Database, table: string): Set<string> =>
  new Set(
    (abs.prepare(`PRAGMA table_info("${table}")`).all() as { name: string }[]).map((r) => r.name),
  );

function checkSchema(abs: Database.Database): void {
  const problems: string[] = [];
  for (const spec of REQUIRED) {
    const cols = columnsOf(abs, spec.table);
    if (cols.size === 0) {
      problems.push(`missing table ${spec.table}`);
      continue;
    }
    for (const c of spec.columns)
      if (!cols.has(c)) problems.push(`missing column ${spec.table}.${c}`);
  }
  if (problems.length > 0) {
    throw new AbsImportError("schema", `unexpected audiobookshelf schema: ${problems.join(", ")}`);
  }
}

interface AbsBookRow extends AbsBook {
  libraryItemId: string;
  bookId: string;
}
interface AbsProgress {
  userId: string;
  bookId: string;
  type: string;
  duration: number;
  currentTime: number;
  isFinished: boolean;
  finishedAt: unknown;
  updatedAt: unknown;
  createdAt: unknown;
}
interface AbsBookmark {
  userId: string;
  libraryItemId: string;
  time: number;
  title: string;
  createdAt: unknown;
}

function readAbs(abs: Database.Database, absLibrary: string | undefined) {
  const has = (t: string) => columnsOf(abs, t).size > 0;
  const liCols = columnsOf(abs, "libraryItems");
  const bookCols = columnsOf(abs, "books");
  const mpCols = columnsOf(abs, "mediaProgresses");

  // Which ABS library: required when there are several book libraries.
  let libraryFilter: string | null = null;
  if (has("libraries")) {
    const libCols = columnsOf(abs, "libraries");
    const typeCol = libCols.has("mediaType") ? ", mediaType" : "";
    const libs = abs.prepare(`SELECT id, name${typeCol} FROM libraries`).all() as {
      id: string;
      name: string;
      mediaType?: string;
    }[];
    const bookLibs = libs.filter((l) => l.mediaType === undefined || l.mediaType === "book");
    if (absLibrary) {
      const m = bookLibs.find((l) => l.id === absLibrary || l.name === absLibrary);
      if (!m)
        throw new AbsImportError("precondition", `no audiobookshelf book library "${absLibrary}"`);
      libraryFilter = m.id;
    } else if (bookLibs.length > 1) {
      throw new AbsImportError(
        "precondition",
        `the audiobookshelf database has ${bookLibs.length} book libraries (${bookLibs.map((l) => l.name).join(", ")}); pass --abs-library`,
      );
    } else if (bookLibs.length === 1) {
      libraryFilter = (bookLibs[0] as { id: string }).id;
    }
  }

  const select = [
    "li.id AS libraryItemId",
    "li.mediaId AS bookId",
    "li.relPath AS relPath",
    "b.title AS title",
    bookCols.has("asin") ? "b.asin AS asin" : "NULL AS asin",
    bookCols.has("isbn") ? "b.isbn AS isbn" : "NULL AS isbn",
  ];
  const where = ["li.mediaType = 'book'"];
  const params: unknown[] = [];
  if (libraryFilter) {
    where.push("li.libraryId = ?");
    params.push(libraryFilter);
  }
  if (liCols.has("isMissing")) where.push("COALESCE(li.isMissing, 0) = 0");
  const rows = abs
    .prepare(
      `SELECT ${select.join(", ")} FROM libraryItems li JOIN books b ON b.id = li.mediaId WHERE ${where.join(" AND ")}`,
    )
    .all(...params) as (Omit<AbsBookRow, "author"> & { author?: string })[];

  const authors = new Map<string, string>();
  if (has("bookAuthors") && has("authors")) {
    for (const r of abs
      .prepare(
        "SELECT ba.bookId AS bookId, a.name AS name FROM bookAuthors ba JOIN authors a ON a.id = ba.authorId ORDER BY ba.createdAt, ba.rowid",
      )
      .all() as { bookId: string; name: string }[]) {
      if (!authors.has(r.bookId)) authors.set(r.bookId, r.name);
    }
  }
  const booksByBookId = new Map<string, AbsBookRow>();
  const booksByLi = new Map<string, AbsBookRow>();
  for (const r of rows) {
    const b: AbsBookRow = { ...r, author: authors.get(r.bookId) ?? null };
    booksByBookId.set(b.bookId, b);
    booksByLi.set(b.libraryItemId, b);
  }

  const users = new Map(
    (abs.prepare("SELECT id, username FROM users").all() as { id: string; username: string }[]).map(
      (u) => [u.id, u.username],
    ),
  );

  const progress = abs
    .prepare(
      `SELECT userId, mediaItemId AS bookId, mediaItemType AS type, duration, currentTime, isFinished, ${
        mpCols.has("finishedAt") ? "finishedAt" : "NULL AS finishedAt"
      }, updatedAt, ${mpCols.has("createdAt") ? "createdAt" : "NULL AS createdAt"} FROM mediaProgresses`,
    )
    .all() as (Omit<AbsProgress, "isFinished"> & { isFinished: number })[];

  // Bookmarks live in a JSON array on `users.bookmarks` (v2.36.1 has no bookmarks table):
  // [{ libraryItemId, title, time, createdAt }]. A table shape is not supported.
  const bookmarks: AbsBookmark[] = [];
  if (columnsOf(abs, "users").has("bookmarks")) {
    for (const u of abs.prepare("SELECT id, bookmarks FROM users").all() as {
      id: string;
      bookmarks: string | null;
    }[]) {
      if (!u.bookmarks) continue;
      try {
        const list = JSON.parse(u.bookmarks) as {
          libraryItemId?: string;
          time?: number;
          title?: string;
          createdAt?: unknown;
        }[];
        for (const b of Array.isArray(list) ? list : []) {
          if (typeof b.libraryItemId === "string" && typeof b.time === "number") {
            bookmarks.push({
              userId: u.id,
              libraryItemId: b.libraryItemId,
              time: b.time,
              title: b.title ?? "",
              createdAt: b.createdAt,
            });
          }
        }
      } catch {
        // an unreadable array is skipped
      }
    }
  }
  return { booksByBookId, booksByLi, users, progress, bookmarks };
}

// --- the import -------------------------------------------------------------------------------

const KIND_TEXT: Record<string, string> = {
  book: "an audiobook",
  sermon: "a sermons",
  music: "a music",
  podcast: "a podcast",
};

/**
 * Looks a library up by name or id and refuses one of the wrong type. `--library` takes audiobook
 * libraries (ABS books are folders; sermons are one item per file, music and podcasts have no books)
 * and `--podcast-library` takes podcast libraries. Runs before anything is read.
 */
export function requireImportLibrary(
  db: AbsImportOptions["db"],
  ref: string,
  kind: "book" | "podcast",
  flag: string,
) {
  const lib = db
    .select()
    .from(libraries)
    .all()
    .find((l) => l.id === ref || l.name === ref);
  if (!lib) throw new AbsImportError("precondition", `no such library: ${ref}`);
  if (lib.kind !== kind) {
    throw new AbsImportError(
      "precondition",
      `library ${lib.name} is ${KIND_TEXT[lib.kind] ?? `a ${lib.kind}`} library, not ${KIND_TEXT[kind]} library (${flag} needs ${KIND_TEXT[kind]} library)`,
    );
  }
  return lib;
}

export function runAbsImport(opts: AbsImportOptions): AbsImportReport {
  const now = opts.now ?? Date.now;
  const lib = requireImportLibrary(opts.db, opts.library, "book", "--library");

  const sbUsers = new Map<string, { id: string; username: string }>();
  for (const [absName, sbName] of opts.userMap) {
    const u = opts.findUser(sbName);
    if (!u)
      throw new AbsImportError(
        "precondition",
        `no such SoundBucket user: ${sbName} (for ${absName})`,
      );
    sbUsers.set(absName, { id: u.id, username: sbName });
  }

  const rows = opts.db.all<{
    id: string;
    source_key: string;
    title: string;
    asin: string | null;
    isbn: string | null;
    duration_ms: number;
    author: string | null;
  }>(
    sql`SELECT items.id, items.source_key, items.title, b.asin, b.isbn, items.duration_ms, (SELECT p.name FROM item_people ip JOIN people p ON p.id = ip.person_id WHERE ip.item_id = items.id AND ip.role = 'author' ORDER BY ip.idx LIMIT 1) AS author FROM items JOIN books b ON b.item_id = items.id WHERE items.library_id = ${lib.id} AND ${VISIBLE}`,
  );
  if (rows.length === 0)
    throw new AbsImportError("precondition", "the library has no visible items: run a scan first");
  const sbItems: SbItem[] = rows.map((r) => ({
    id: r.id,
    rel: r.source_key.slice(lib.prefix.length).replace(/\/$/, ""),
    title: r.title,
    asin: r.asin,
    isbn: r.isbn,
    author: r.author,
    durationMs: r.duration_ms,
  }));
  const index = buildIndex(sbItems);

  let abs: Database.Database;
  try {
    abs = new Database(opts.absPath, { readonly: true, fileMustExist: true });
  } catch (err) {
    throw new AbsImportError(
      "precondition",
      `cannot open the audiobookshelf database: ${err instanceof Error ? err.message : err}`,
    );
  }
  try {
    checkSchema(abs);
    const data = readAbs(abs, opts.absLibrary);
    const progressSvc = createProgressService({ db: opts.db, now });

    const matchCache = new Map<string, MatchResult>();
    const matchOf = (b: AbsBookRow): MatchResult => {
      let m = matchCache.get(b.bookId);
      if (!m) {
        m = matchBook(b, index, opts.prefixStrip);
        matchCache.set(b.bookId, m);
      }
      return m;
    };

    const report: AbsImportReport = {
      applied: opts.apply,
      library: lib.name,
      users: [],
      unmappedUsers: [],
      totals: {
        matched: 0,
        ambiguous: 0,
        unmatched: 0,
        progressCreated: 0,
        progressUpdated: 0,
        progressSkippedNewer: 0,
        bookmarksCreated: 0,
        bookmarksSkipped: 0,
        episodesSkipped: 0,
      },
    };

    const unmapped = new Map<string, number>();
    for (const p of data.progress) {
      const name = data.users.get(p.userId);
      if (name && !sbUsers.has(name)) unmapped.set(name, (unmapped.get(name) ?? 0) + 1);
    }
    report.unmappedUsers = [...unmapped].map(([absUser, progressRows]) => ({
      absUser,
      progressRows,
    }));

    for (const [absName, sb] of sbUsers) {
      const absUserId = [...data.users].find(([, n]) => n === absName)?.[0];
      const ur: UserReport = {
        absUser: absName,
        sbUser: sb.username,
        matched: { path: 0, asin: 0, isbn: 0, title: 0 },
        ambiguous: [],
        unmatched: [],
        progress: { created: 0, updated: 0, skippedNewer: 0, skippedEmpty: 0, skippedBadDate: 0 },
        bookmarks: { created: 0, skipped: 0 },
        episodesSkipped: 0,
      };
      report.users.push(ur);
      if (!absUserId) continue;

      const seenBooks = new Set<string>();
      const countBook = (b: AbsBookRow, m: MatchResult) => {
        if (seenBooks.has(b.bookId)) return;
        seenBooks.add(b.bookId);
        const ref = { absPath: b.relPath, title: b.title };
        if (m.status === "matched") ur.matched[m.rule]++;
        else if (m.status === "ambiguous") ur.ambiguous.push(ref);
        else ur.unmatched.push(ref);
      };

      type Op =
        | { kind: "progress"; item: SbItem; input: Parameters<typeof decideProgress>[1] }
        | { kind: "bookmark"; item: SbItem; positionMs: number; note: string; at: number };
      const ops: Op[] = [];

      for (const p of data.progress) {
        if (p.userId !== absUserId) continue;
        if (p.type !== "book") {
          ur.episodesSkipped++; // counted; episode progress cannot be matched without episodes
          continue;
        }
        const b = data.booksByBookId.get(p.bookId);
        if (!b) continue; // another ABS library, or a missing item
        const m = matchOf(b);
        countBook(b, m);
        if (m.status !== "matched") continue;
        const positionMs = Math.min(Math.round(Number(p.currentTime) * 1000), m.item.durationMs);
        if (!p.isFinished && positionMs <= 0) {
          ur.progress.skippedEmpty++;
          continue;
        }
        const at = parseAbsDate(p.updatedAt) ?? parseAbsDate(p.createdAt);
        if (at === null) {
          ur.progress.skippedBadDate++;
          continue;
        }
        ops.push({
          kind: "progress",
          item: m.item,
          input: {
            positionMs: Math.max(positionMs, 0),
            durationMs: m.item.durationMs,
            isFinished: Boolean(p.isFinished),
            clientUpdatedAt: at,
            deviceId: "abs-import",
            finishedAt: p.isFinished ? parseAbsDate(p.finishedAt) : null,
          },
        });
      }
      for (const bm of data.bookmarks) {
        if (bm.userId !== absUserId) continue;
        const b = data.booksByLi.get(bm.libraryItemId);
        if (!b) continue;
        const m = matchOf(b);
        countBook(b, m);
        if (m.status !== "matched") continue;
        ops.push({
          kind: "bookmark",
          item: m.item,
          positionMs: Math.min(Math.max(Math.round(Number(bm.time) * 1000), 0), m.item.durationMs),
          note: String(bm.title ?? "").slice(0, 500),
          at: parseAbsDate(bm.createdAt) ?? now(),
        });
      }

      const existingBookmarks = new Map<string, { positionMs: number; note: string }[]>();
      const existingFor = (itemId: string) => {
        let l = existingBookmarks.get(itemId);
        if (!l) {
          l = progressSvc
            .bookmarksOnItem(sb.id, itemId)
            .map((x) => ({ positionMs: x.positionMs, note: x.note }));
          existingBookmarks.set(itemId, l);
        }
        return l;
      };

      const run = (tx: Parameters<Parameters<Db["transaction"]>[0]>[0] | null) => {
        for (const op of ops) {
          if (op.kind === "progress") {
            const row = opts.db
              .select()
              .from(progress)
              .where(
                and(
                  eq(progress.userId, sb.id),
                  eq(progress.targetType, "book"),
                  eq(progress.targetId, op.item.id),
                ),
              )
              .get();
            const decision = decideProgress(
              row && {
                positionMs: row.positionMs,
                durationMs: row.durationMs,
                isFinished: row.isFinished,
                finishedAt: row.finishedAt,
                clientUpdatedAt: row.clientUpdatedAt,
                serverUpdatedAt: row.serverUpdatedAt,
                deviceId: row.deviceId,
              },
              op.input,
              now(),
              { maxAgeMs: Number.POSITIVE_INFINITY },
            );
            if (!decision.applied) ur.progress.skippedNewer++;
            else {
              if (row) ur.progress.updated++;
              else ur.progress.created++;
              if (tx) {
                // The same last-write-wins function as the API, never recording play history.
                progressSvc.writeProgress(sb.id, op.item.id, op.input, {
                  history: false,
                  maxAgeMs: Number.POSITIVE_INFINITY,
                  tx,
                });
              }
            }
          } else {
            const known = existingFor(op.item.id);
            if (
              known.some(
                (k) => Math.abs(k.positionMs - op.positionMs) <= 1000 && k.note === op.note,
              )
            ) {
              ur.bookmarks.skipped++;
              continue;
            }
            known.push({ positionMs: op.positionMs, note: op.note });
            ur.bookmarks.created++;
            if (tx) {
              progressSvc.writeBookmark(
                sb.id,
                randomUUID(),
                {
                  itemId: op.item.id,
                  positionMs: op.positionMs,
                  note: op.note,
                  clientUpdatedAt: op.at,
                },
                op.item.durationMs,
                tx,
                { maxAgeMs: Number.POSITIVE_INFINITY },
              );
            }
          }
        }
      };
      if (opts.apply) {
        // All writes for one user are one transaction.
        immediate(opts.db, (tx) => run(tx));
        opts.onApplied?.(sb.id, {
          progressCreated: ur.progress.created,
          progressUpdated: ur.progress.updated,
          progressSkippedNewer: ur.progress.skippedNewer,
          bookmarksCreated: ur.bookmarks.created,
          bookmarksSkipped: ur.bookmarks.skipped,
        });
      } else run(null);
    }

    for (const u of report.users) {
      const t = report.totals;
      t.matched += u.matched.path + u.matched.asin + u.matched.isbn + u.matched.title;
      t.ambiguous += u.ambiguous.length;
      t.unmatched += u.unmatched.length;
      t.progressCreated += u.progress.created;
      t.progressUpdated += u.progress.updated;
      t.progressSkippedNewer += u.progress.skippedNewer;
      t.bookmarksCreated += u.bookmarks.created;
      t.bookmarksSkipped += u.bookmarks.skipped;
      t.episodesSkipped += u.episodesSkipped;
    }
    return report;
  } finally {
    abs.close();
  }
}

// --- podcasts: subscriptions only (phase 4, 4a.14) ----------------------------------------------

export interface AbsPodcastImportOptions {
  db: Db;
  absPath: string;
  /** SoundBucket podcast library name or id. */
  library: string;
  /** ABS username -> SoundBucket username; every mapped user follows each imported show. */
  userMap: Map<string, string>;
  apply: boolean;
  now?: () => number;
  findUser: (username: string) => { id: string } | undefined;
  onApplied?: (sbUserId: string, counts: Record<string, number>) => void;
}

export interface AbsPodcastReport {
  applied: boolean;
  library: string;
  created: number;
  existing: number;
  /** Follows that were (or would be) added, counting each mapped user once per show. */
  followsCreated: number;
  /** No feed URL (or one that is not a valid http(s) URL): reported and skipped. */
  skipped: { title: string; reason: "no_feed_url" | "invalid_feed_url" }[];
  shows: { title: string; host: string; status: "created" | "existing" }[];
  /** `mediaProgresses` rows of type `podcastEpisode`: episodes cannot be matched without episodes. */
  episodeProgressSkipped: number;
}

/**
 * Import the ABS podcast subscriptions (feed URLs) as `pending` podcast items in a SoundBucket
 * podcast library. No network at all, dry run or apply: the server's poller fetches the feeds
 * afterwards, under the SSRF policy. Idempotent: an existing `(library, feed hash)` is `existing`.
 */
export function runAbsPodcastImport(opts: AbsPodcastImportOptions): AbsPodcastReport {
  const now = opts.now ?? Date.now;
  const lib = requireImportLibrary(opts.db, opts.library, "podcast", "--podcast-library");
  const users: { id: string }[] = [];
  for (const [absName, sbName] of opts.userMap) {
    const u = opts.findUser(sbName);
    if (!u) {
      throw new AbsImportError(
        "precondition",
        `no such SoundBucket user: ${sbName} (for ${absName})`,
      );
    }
    users.push(u);
  }
  let abs: Database.Database;
  try {
    abs = new Database(opts.absPath, { readonly: true, fileMustExist: true });
  } catch (err) {
    throw new AbsImportError(
      "precondition",
      `cannot open the audiobookshelf database: ${err instanceof Error ? err.message : err}`,
    );
  }
  try {
    const problems: string[] = [];
    for (const spec of [
      { table: "libraryItems", columns: ["id", "mediaId", "mediaType"] },
      { table: "podcasts", columns: ["id", "title", "feedURL"] },
      { table: "mediaProgresses", columns: ["mediaItemType"] },
    ]) {
      const cols = columnsOf(abs, spec.table);
      if (cols.size === 0) problems.push(`missing table ${spec.table}`);
      else
        for (const c of spec.columns)
          if (!cols.has(c)) problems.push(`missing column ${spec.table}.${c}`);
    }
    if (problems.length > 0) {
      throw new AbsImportError(
        "schema",
        `unexpected audiobookshelf schema: ${problems.join(", ")}`,
      );
    }
    const liCols = columnsOf(abs, "libraryItems");
    const rows = abs
      .prepare(
        `SELECT p.title AS title, p.feedURL AS feedUrl FROM libraryItems li JOIN podcasts p ON p.id = li.mediaId WHERE li.mediaType = 'podcast'${
          liCols.has("isMissing") ? " AND COALESCE(li.isMissing, 0) = 0" : ""
        }`,
      )
      .all() as { title: string | null; feedUrl: string | null }[];
    const episodeProgressSkipped = (
      abs
        .prepare("SELECT count(*) AS n FROM mediaProgresses WHERE mediaItemType = 'podcastEpisode'")
        .get() as { n: number }
    ).n;

    const report: AbsPodcastReport = {
      applied: opts.apply,
      library: lib.name,
      created: 0,
      existing: 0,
      followsCreated: 0,
      skipped: [],
      shows: [],
      episodeProgressSkipped,
    };
    const t = now();
    const run = (tx: Parameters<Parameters<Db["transaction"]>[0]>[0] | null) => {
      for (const r of rows) {
        const title = (r.title ?? "").trim() || "Untitled podcast";
        const raw = (r.feedUrl ?? "").trim();
        if (raw === "") {
          report.skipped.push({ title, reason: "no_feed_url" });
          continue;
        }
        const syn = checkUrlSyntax(raw);
        if (!syn.ok) {
          report.skipped.push({ title, reason: "invalid_feed_url" });
          continue;
        }
        const normalised = normaliseFeedUrl(syn.url.href);
        const sourceKey = sourceKeyOf(normalised);
        const found = opts.db
          .select({ id: items.id })
          .from(items)
          .where(and(eq(items.libraryId, lib.id), eq(items.sourceKey, sourceKey)))
          .get();
        let itemId = found?.id;
        const host = hostForLog(normalised);
        if (found) {
          report.existing++;
          report.shows.push({ title, host, status: "existing" });
        } else {
          report.created++;
          report.shows.push({ title, host, status: "created" });
          if (tx) {
            itemId = randomUUID();
            tx.insert(items)
              .values({
                id: itemId,
                libraryId: lib.id,
                kind: "podcast",
                sourceKey,
                title,
                sortTitle: sortTitleOf(title),
                fingerprint: "",
                addedAt: t,
                updatedAt: t,
              })
              .run();
            tx.insert(podcasts)
              .values({
                itemId,
                feedUrl: normalised,
                feedUrlHash: feedUrlHash(normalised),
                storageMode: "stream",
                feedStatus: "pending",
                nextPollAt: t,
                createdAt: t,
              })
              .run();
          }
        }
        for (const u of users) {
          const has =
            itemId !== undefined &&
            opts.db
              .select({ u: podcastFollows.userId })
              .from(podcastFollows)
              .where(and(eq(podcastFollows.userId, u.id), eq(podcastFollows.podcastItemId, itemId)))
              .get() !== undefined;
          if (has) continue;
          report.followsCreated++;
          if (tx && itemId) {
            tx.insert(podcastFollows)
              .values({ userId: u.id, podcastItemId: itemId, createdAt: t })
              .onConflictDoNothing()
              .run();
          }
        }
      }
    };
    if (opts.apply) {
      immediate(opts.db, (tx) => run(tx));
      for (const u of users) {
        opts.onApplied?.(u.id, {
          podcastsCreated: report.created,
          podcastsExisting: report.existing,
          episodeProgressSkipped,
        });
      }
    } else run(null);
    return report;
  } finally {
    abs.close();
  }
}

export function formatPodcastReport(r: AbsPodcastReport): string[] {
  const out: string[] = [
    `${r.applied ? "APPLIED" : "DRY RUN (nothing written; pass --apply to write)"} podcast subscriptions for library "${r.library}"`,
  ];
  for (const s of r.shows) {
    out.push(
      `  ${s.status === "created" ? (r.applied ? "created" : "would create") : "existing"}: ${s.title} (${s.host})`,
    );
  }
  for (const s of r.skipped) {
    out.push(
      `  skipped: ${s.title} (${s.reason === "no_feed_url" ? "no feed URL" : "feed URL is not a valid http(s) URL"})`,
    );
  }
  out.push(
    `podcasts: ${r.applied ? "created" : "would create"} ${r.created}, existing ${r.existing}, follows ${r.applied ? "added" : "would add"} ${r.followsCreated}, skipped ${r.skipped.length}`,
  );
  out.push("feeds are fetched by the server's poller after the import (nothing was fetched now)");
  out.push(`podcast episode progress skipped: ${r.episodeProgressSkipped}`);
  return out;
}

export function formatReport(r: AbsImportReport): string[] {
  const out: string[] = [];
  out.push(
    `${r.applied ? "APPLIED" : "DRY RUN (nothing written; pass --apply to write)"} for library "${r.library}"`,
  );
  for (const u of r.users) {
    out.push(`user ${u.absUser} -> ${u.sbUser}`);
    out.push(
      `  books matched: path ${u.matched.path}, asin ${u.matched.asin}, isbn ${u.matched.isbn}, title ${u.matched.title}; ambiguous ${u.ambiguous.length}; unmatched ${u.unmatched.length}`,
    );
    for (const b of u.ambiguous) out.push(`    ambiguous: ${b.absPath} (${b.title})`);
    for (const b of u.unmatched) out.push(`    unmatched: ${b.absPath} (${b.title})`);
    out.push(
      `  progress: ${r.applied ? "created" : "would create"} ${u.progress.created}, ${r.applied ? "updated" : "would update"} ${u.progress.updated}, skipped (newer in SoundBucket) ${u.progress.skippedNewer}, skipped (nothing played) ${u.progress.skippedEmpty}`,
    );
    out.push(
      `  bookmarks: ${r.applied ? "created" : "would create"} ${u.bookmarks.created}, skipped ${u.bookmarks.skipped}`,
    );
    if (u.episodesSkipped > 0) out.push(`  podcast episode progress skipped: ${u.episodesSkipped}`);
  }
  for (const m of r.unmappedUsers)
    out.push(`unmapped ABS user skipped: ${m.absUser} (${m.progressRows} progress rows)`);
  const t = r.totals;
  out.push(
    `totals: matched ${t.matched}, ambiguous ${t.ambiguous}, unmatched ${t.unmatched}; progress +${t.progressCreated} ~${t.progressUpdated} newer ${t.progressSkippedNewer}; bookmarks +${t.bookmarksCreated} skipped ${t.bookmarksSkipped}; episodes skipped ${t.episodesSkipped}`,
  );
  return out;
}
