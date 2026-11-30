import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import Database from "better-sqlite3";

/**
 * A synthetic audiobookshelf v2.36.1 database. The DDL mirrors the real v2.36.1 schema (checked
 * against a real database); every name and value in it is invented. `pash` and `token` are filled
 * with a sentinel to prove they are never read. Bookmarks live in a JSON array on `users` only.
 */
export const SECRET = "SECRET-PASH-DO-NOT-LEAK";

export interface AbsFixtureOptions {
  bookmarks: "json" | "none";
  /** Drop a column the importer needs, to test the schema check. */
  omit?: { table: string; column: string };
  twoLibraries?: boolean;
  /** Feed URL of the one podcast (`null`: a podcast without a feed). Default: a test URL with a token. */
  podcastFeedUrl?: string | null;
  /** More podcasts in the podcast library (phase 4 importer tests). */
  extraPodcasts?: { id: string; title: string; feedUrl: string | null }[];
}

export interface AbsBookSpec {
  id: string;
  title: string;
  relPath: string;
  asin?: string;
  isbn?: string;
  author?: string;
  isFile?: boolean;
  libraryId?: string;
}

export function createAbsDb(path: string, opts: AbsFixtureOptions, books: AbsBookSpec[]) {
  const db = new Database(path);
  const col = (table: string, name: string, type: string) =>
    opts.omit?.table === table && opts.omit.column === name ? "" : `${name} ${type},`;
  db.exec(`
    CREATE TABLE users (id UUID PRIMARY KEY, username VARCHAR(255), email VARCHAR(255), pash VARCHAR(255), type VARCHAR(255), token VARCHAR(255), isActive TINYINT(1) DEFAULT 0, isLocked TINYINT(1) DEFAULT 0, lastSeen DATETIME, permissions JSON${opts.bookmarks === "json" ? ", bookmarks JSON" : ""}, extraData JSON, createdAt DATETIME, updatedAt DATETIME);
    CREATE TABLE libraries (id UUID PRIMARY KEY, name VARCHAR(255), displayOrder INTEGER, icon VARCHAR(255), mediaType VARCHAR(255), provider VARCHAR(255), settings JSON, extraData JSON, createdAt DATETIME, updatedAt DATETIME);
    CREATE TABLE libraryItems (id UUID PRIMARY KEY, ino VARCHAR(255), path VARCHAR(255), ${col("libraryItems", "relPath", "VARCHAR(255)")} mediaId UUID, mediaType VARCHAR(255), isFile TINYINT(1), isMissing TINYINT(1) DEFAULT 0, isInvalid TINYINT(1), size BIGINT, libraryFiles JSON, title VARCHAR(255), titleIgnorePrefix VARCHAR(255), authorNamesFirstLast VARCHAR(255), authorNamesLastFirst VARCHAR(255), createdAt DATETIME, updatedAt DATETIME, libraryId UUID, libraryFolderId UUID);
    CREATE TABLE books (id UUID PRIMARY KEY, title VARCHAR(255), titleIgnorePrefix VARCHAR(255), subtitle VARCHAR(255), publishedYear VARCHAR(255), publishedDate VARCHAR(255), publisher VARCHAR(255), description TEXT, isbn VARCHAR(255), asin VARCHAR(255), language VARCHAR(255), duration FLOAT, narrators JSON, audioFiles JSON, chapters JSON, tags JSON, genres JSON, createdAt DATETIME, updatedAt DATETIME);
    CREATE TABLE authors (id UUID PRIMARY KEY, name VARCHAR(255), lastFirst VARCHAR(255), asin VARCHAR(255), createdAt DATETIME, updatedAt DATETIME, libraryId UUID);
    CREATE TABLE bookAuthors (id UUID PRIMARY KEY, createdAt DATETIME, bookId UUID, authorId UUID, UNIQUE (bookId, authorId));
    CREATE TABLE mediaProgresses (id UUID PRIMARY KEY, mediaItemId UUID, mediaItemType VARCHAR(255), duration FLOAT, currentTime FLOAT, isFinished TINYINT(1), hideFromContinueListening TINYINT(1), ebookLocation VARCHAR(255), ebookProgress FLOAT, finishedAt DATETIME, extraData JSON, podcastId UUID, createdAt DATETIME, updatedAt DATETIME, userId UUID);
    CREATE TABLE podcasts (id UUID PRIMARY KEY, title VARCHAR(255), titleIgnorePrefix VARCHAR(255), author VARCHAR(255), releaseDate VARCHAR(255), feedURL VARCHAR(255), imageURL VARCHAR(255), description TEXT, itunesPageURL VARCHAR(255), itunesId VARCHAR(255), language VARCHAR(255), explicit TINYINT(1), createdAt DATETIME, updatedAt DATETIME);
  `);
  const feed =
    opts.podcastFeedUrl === undefined
      ? "https://feeds.example.test/some-show.xml?token=SECRET-FEED-TOKEN"
      : opts.podcastFeedUrl;
  db.prepare("INSERT INTO podcasts (id, title, feedURL) VALUES ('pod1', 'Some Show', ?)").run(feed);
  for (const p of opts.extraPodcasts ?? []) {
    db.prepare("INSERT INTO podcasts (id, title, feedURL) VALUES (?,?,?)").run(
      p.id,
      p.title,
      p.feedUrl,
    );
    db.prepare(
      "INSERT INTO libraryItems (id, libraryId, mediaId, mediaType, isFile, relPath, path) VALUES (?,?,?,?,?,?,?)",
    ).run(`li-${p.id}`, "lib-pod", p.id, "podcast", 0, p.title, `/podcasts/${p.title}`);
  }
  const addLib = db.prepare("INSERT INTO libraries (id, name, mediaType) VALUES (?,?,?)");
  addLib.run("lib1", "Audiobooks", "book");
  addLib.run("lib-pod", "Shows", "podcast"); // the real database has a podcast library too
  if (opts.twoLibraries) addLib.run("lib2", "More", "book");
  for (const [id, name] of [
    ["u1", "alice"],
    ["u2", "bob"],
    ["u3", "carol"],
  ] as const) {
    db.prepare("INSERT INTO users (id, username, pash, token) VALUES (?,?,?,?)").run(
      id,
      name,
      SECRET,
      SECRET,
    );
  }
  if (!opts.omit) {
    db.prepare(
      "INSERT INTO libraryItems (id, libraryId, mediaId, mediaType, isFile, relPath, path) VALUES ('li-pod','lib-pod','pod1','podcast',0,'Some Show','/podcasts/Some Show')",
    ).run();
  }
  for (const b of books) {
    db.prepare("INSERT INTO books (id, title, asin, isbn) VALUES (?,?,?,?)").run(
      `book-${b.id}`,
      b.title,
      b.asin ?? null,
      b.isbn ?? null,
    );
    db.prepare(
      "INSERT INTO libraryItems (id, libraryId, mediaId, mediaType, isFile, relPath, path) VALUES (?,?,?,?,?,?,?)",
    ).run(
      `li-${b.id}`,
      b.libraryId ?? "lib1",
      `book-${b.id}`,
      "book",
      b.isFile ? 1 : 0,
      b.relPath,
      `/audiobooks/${b.relPath}`,
    );
    if (b.author) {
      db.prepare("INSERT OR IGNORE INTO authors (id, name) VALUES (?,?)").run(
        `a-${b.author}`,
        b.author,
      );
      db.prepare("INSERT INTO bookAuthors (id, bookId, authorId) VALUES (?,?,?)").run(
        `ba-${b.id}`,
        `book-${b.id}`,
        `a-${b.author}`,
      );
    }
  }
  return {
    db,
    progress(
      userId: string,
      bookId: string,
      p: {
        duration: number;
        currentTime: number;
        isFinished?: boolean;
        finishedAt?: unknown;
        updatedAt: unknown;
        type?: string;
      },
    ) {
      db.prepare(
        "INSERT INTO mediaProgresses (id, userId, mediaItemId, mediaItemType, duration, currentTime, isFinished, finishedAt, createdAt, updatedAt) VALUES (?,?,?,?,?,?,?,?,?,?)",
      ).run(
        `mp-${userId}-${bookId}`,
        userId,
        p.type === "podcastEpisode" ? bookId : `book-${bookId}`,
        p.type ?? "book",
        p.duration,
        p.currentTime,
        p.isFinished ? 1 : 0,
        p.finishedAt ?? null,
        p.updatedAt,
        p.updatedAt,
      );
    },
    bookmark(userId: string, bookId: string, time: number, title: string, createdAt: unknown) {
      {
        const row = db.prepare("SELECT bookmarks FROM users WHERE id = ?").get(userId) as {
          bookmarks: string | null;
        };
        const list = row.bookmarks ? (JSON.parse(row.bookmarks) as unknown[]) : [];
        list.push({ libraryItemId: `li-${bookId}`, time, title, createdAt });
        db.prepare("UPDATE users SET bookmarks = ? WHERE id = ?").run(JSON.stringify(list), userId);
      }
    },
    close: () => db.close(),
  };
}

export const checksum = (path: string) =>
  createHash("sha256").update(readFileSync(path)).digest("hex");
