import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openDatabase } from "../../src/db/client.js";
import { MIGRATIONS_FOLDER, migrate } from "../../src/db/migrate.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sb-mig32-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** A copy of the migrations folder whose journal stops before 0032 (the state of a live install). */
function folderBefore0032(): string {
  const old = join(dir, "old-migrations");
  cpSync(MIGRATIONS_FOLDER, old, { recursive: true });
  const jp = join(old, "meta", "_journal.json");
  const journal = JSON.parse(readFileSync(jp, "utf8")) as { entries: { tag: string }[] };
  journal.entries = journal.entries.filter((e) => e.tag < "0032");
  writeFileSync(jp, JSON.stringify(journal));
  return old;
}

describe("migration 0032: sermons become libraries.kind / items.kind = 'sermon'", () => {
  it("converts sermons-layout libraries and their items in place and keeps user data", () => {
    const { sqlite, db, close } = openDatabase(join(dir, "a.db"));
    migrate(db, folderBefore0032());
    sqlite.pragma("foreign_keys = OFF");

    // Minimal rows: every NOT NULL column without a default gets a placeholder.
    const insert = (table: string, values: Record<string, unknown>) => {
      const cols = sqlite.prepare(`PRAGMA table_info(${table})`).all() as {
        name: string;
        type: string;
        notnull: number;
        pk: number;
        dflt_value: string | null;
      }[];
      const row: Record<string, unknown> = { ...values };
      for (const c of cols) {
        if (c.name in row || !c.notnull || c.dflt_value !== null) continue;
        if (c.pk && c.type.toLowerCase() === "integer") continue; // rowid alias
        row[c.name] = c.type.toLowerCase().includes("int") ? 1 : `${table}-${c.name}`;
      }
      const names = Object.keys(row);
      sqlite
        .prepare(
          `INSERT INTO ${table} (${names.map((n) => `"${n}"`).join(",")}) VALUES (${names.map(() => "?").join(",")})`,
        )
        .run(...Object.values(row));
    };

    insert("users", { id: "u1", username: "ann" });
    insert("libraries", {
      id: "lib-sermons",
      name: "Sermons",
      kind: "book",
      book_layout: "sermons",
      prefix: "s/",
    });
    insert("libraries", {
      id: "lib-books",
      name: "Books",
      kind: "book",
      book_layout: "folders",
      prefix: "b/",
    });
    insert("libraries", { id: "lib-music", name: "Music", kind: "music", prefix: "m/" });
    insert("libraries", { id: "lib-pods", name: "Pods", kind: "podcast", prefix: "p/" });
    insert("items", {
      id: "sermon-1",
      library_id: "lib-sermons",
      kind: "book",
      source_key: "s/a.mp3",
    });
    insert("items", {
      id: "sermon-2",
      library_id: "lib-sermons",
      kind: "book",
      source_key: "s/b.mp3",
    });
    insert("items", { id: "book-1", library_id: "lib-books", kind: "book", source_key: "b/x/" });
    insert("items", { id: "album-1", library_id: "lib-music", kind: "album", source_key: "m/x/" });
    insert("items", { id: "pod-1", library_id: "lib-pods", kind: "podcast", source_key: "p/x" });
    for (const id of ["sermon-1", "book-1"]) {
      insert("progress", { user_id: "u1", target_type: "book", target_id: id, position_ms: 1234 });
      insert("play_history", {
        user_id: "u1",
        target_type: "book",
        target_id: id,
        listened_ms: 99,
      });
      insert("bookmarks", { user_id: "u1", id: `bm-${id}`, book_item_id: id });
    }
    sqlite.exec(
      "INSERT INTO item_search (item_id, library_id, title, subtitle, authors, narrators, series) VALUES ('sermon-1','lib-sermons','Faith','','Pastor','','')",
    );

    migrate(db); // the real folder: applies 0032

    const libs = sqlite.prepare("SELECT id, kind, book_layout FROM libraries ORDER BY id").all();
    expect(libs).toEqual([
      { id: "lib-books", kind: "book", book_layout: "folders" },
      { id: "lib-music", kind: "music", book_layout: "folders" },
      { id: "lib-pods", kind: "podcast", book_layout: "folders" },
      { id: "lib-sermons", kind: "sermon", book_layout: "folders" },
    ]);
    // Same ids, only the sermon items change kind.
    expect(sqlite.prepare("SELECT id, kind FROM items ORDER BY id").all()).toEqual([
      { id: "album-1", kind: "album" },
      { id: "book-1", kind: "book" },
      { id: "pod-1", kind: "podcast" },
      { id: "sermon-1", kind: "sermon" },
      { id: "sermon-2", kind: "sermon" },
    ]);
    // Progress, play history, bookmarks and search rows are keyed by id and untouched.
    expect(
      sqlite.prepare("SELECT target_id, position_ms FROM progress ORDER BY target_id").all(),
    ).toEqual([
      { target_id: "book-1", position_ms: 1234 },
      { target_id: "sermon-1", position_ms: 1234 },
    ]);
    expect(sqlite.prepare("SELECT count(*) AS n FROM play_history").get()).toEqual({ n: 2 });
    expect(sqlite.prepare("SELECT count(*) AS n FROM bookmarks").get()).toEqual({ n: 2 });
    expect(
      sqlite.prepare("SELECT library_id FROM item_search WHERE item_id = 'sermon-1'").get(),
    ).toEqual({ library_id: "lib-sermons" });
    close();
  });
});
