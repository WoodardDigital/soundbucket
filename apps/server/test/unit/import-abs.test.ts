import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runCli } from "../../src/cli.js";
import { openDatabase } from "../../src/db/client.js";
import { migrate } from "../../src/db/migrate.js";
import {
  AbsImportError,
  buildIndex,
  matchBook,
  normalizeRelPath,
  normalizeText,
  parseAbsDate,
  runAbsImport,
} from "../../src/import/abs.js";
import { type AbsBookSpec, checksum, createAbsDb, SECRET } from "../helpers/abs-fixture.js";
import { type AuthEnv, makeAuthEnv } from "../helpers/auth-env.js";
import { seedBook } from "../helpers/media-env.js";

let dir: string;
let env: AuthEnv;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sb-abs-"));
  env = makeAuthEnv();
});
afterEach(() => {
  env.cleanup();
  rmSync(dir, { recursive: true, force: true });
});

describe("pure helpers", () => {
  it("normalises text and paths", () => {
    expect(normalizeText("The Colour of Magic!")).toBe("colour of magic");
    expect(normalizeText("Émile  Zola")).toBe("emile zola");
    expect(normalizeRelPath("/audiobooks/A/B/", "/audiobooks")).toBe("A/B");
    expect(normalizeRelPath("A\\B")).toBe("A/B");
  });
  it("parses both ABS date shapes", () => {
    expect(parseAbsDate(1_700_000_000_000)).toBe(1_700_000_000_000);
    expect(parseAbsDate("1700000000000")).toBe(1_700_000_000_000);
    expect(parseAbsDate("2023-11-14 22:13:20.000 +00:00")).toBe(Date.UTC(2023, 10, 14, 22, 13, 20));
    expect(parseAbsDate("2023-11-14T22:13:20.000Z")).toBe(Date.UTC(2023, 10, 14, 22, 13, 20));
    expect(parseAbsDate("garbage")).toBeNull();
    expect(parseAbsDate(null)).toBeNull();
  });
  it("matches by rule order and flags ambiguity", () => {
    const item = (
      id: string,
      rel: string,
      extra: Partial<{ asin: string; isbn: string; title: string; author: string }> = {},
    ) => ({
      id,
      rel,
      title: extra.title ?? rel,
      asin: extra.asin ?? null,
      isbn: extra.isbn ?? null,
      author: extra.author ?? null,
      durationMs: 1000,
    });
    const idx = buildIndex([
      item("1", "A/One", { asin: "B1" }),
      item("2", "A/Two", { asin: "B2", title: "Same", author: "X" }),
      item("3", "A/Three", { asin: "B2", title: "Same", author: "X" }),
    ]);
    const b = (
      relPath: string,
      extra: Partial<{ asin: string; isbn: string; title: string; author: string }> = {},
    ) => ({
      relPath,
      title: extra.title ?? "t",
      asin: extra.asin ?? null,
      isbn: extra.isbn ?? null,
      author: extra.author ?? null,
    });
    expect(matchBook(b("A/One"), idx)).toMatchObject({ status: "matched", rule: "path" });
    expect(matchBook(b("zzz", { asin: "b1" }), idx)).toMatchObject({
      status: "matched",
      rule: "asin",
    });
    expect(matchBook(b("zzz", { asin: "B2" }), idx)).toEqual({ status: "ambiguous" });
    expect(matchBook(b("zzz", { title: "Same", author: "x" }), idx)).toEqual({
      status: "ambiguous",
    });
    expect(matchBook(b("zzz", { title: "Nothing" }), idx)).toEqual({ status: "unmatched" });
  });
});

function seedLibrary() {
  const lib = env.svc.libraries.create({ name: "Books", kind: "book", prefix: "books/" });
  const alice = env.svc.users.create({ username: "alice_sb", passwordHash: "x", isAdmin: false });
  const bob = env.svc.users.create({ username: "bob_sb", passwordHash: "x", isAdmin: false });
  const mk = (
    sourceKey: string,
    title: string,
    authors: string[],
    extra: { asin?: string; isbn?: string; duration?: number } = {},
  ) => {
    const r = seedBook(env, {
      libraryId: lib.id,
      sourceKey,
      title,
      authors,
      files: [
        {
          key: `${sourceKey}${sourceKey.endsWith("/") ? "f.mp3" : ""}`,
          size: 10,
          durationMs: extra.duration ?? 100_000,
        },
      ],
    });
    if (extra.asin)
      env.opened.sqlite
        .prepare("UPDATE books SET asin = ? WHERE item_id = ?")
        .run(extra.asin, r.itemId);
    if (extra.isbn)
      env.opened.sqlite
        .prepare("UPDATE books SET isbn = ? WHERE item_id = ?")
        .run(extra.isbn, r.itemId);
    return r.itemId;
  };
  const ids = {
    emma: mk("books/Austen/Emma/", "Emma", ["Jane Austen"]),
    loose: mk("books/Loose Book.mp3", "Loose Book", []),
    asin: mk("books/Other/By Asin/", "Renamed By Asin", ["Someone"], { asin: "B0ASIN" }),
    isbn: mk("books/Other/By Isbn/", "Renamed By Isbn", ["Someone"], { isbn: "9781234567897" }),
    title: mk("books/Terry/Discworld/Vol 1 - The Colour of Magic/", "The Colour of Magic", [
      "Terry Pratchett",
    ]),
    amb1: mk("books/X/Dup One/", "Dup", ["D"], { asin: "B0DUP" }),
    amb2: mk("books/X/Dup Two/", "Dup", ["D"], { asin: "B0DUP" }),
    newer: mk("books/N/Newer/", "Newer", ["N"]),
  };
  return { lib, alice, bob, ids };
}

const books: AbsBookSpec[] = [
  { id: "emma", title: "Emma", relPath: "Austen/Emma" },
  { id: "loose", title: "Loose Book", relPath: "Loose Book.mp3", isFile: true },
  { id: "asin", title: "Whatever", relPath: "gone/asin", asin: "b0asin" },
  { id: "isbn", title: "Whatever 2", relPath: "gone/isbn", isbn: "9781234567897" },
  { id: "title", title: "The Colour Of Magic!", relPath: "gone/title", author: "terry pratchett" },
  { id: "amb", title: "Dup", relPath: "gone/dup", asin: "B0DUP" },
  { id: "none", title: "Not In SoundBucket", relPath: "gone/none" },
  { id: "newer", title: "Newer", relPath: "N/Newer" },
];

function fixture(bookmarks: "json" | "none" = "json") {
  const path = join(dir, "abs.sqlite");
  const abs = createAbsDb(path, { bookmarks }, books);
  abs.progress("u1", "emma", {
    duration: 100,
    currentTime: 42.5,
    updatedAt: "2023-11-14 22:13:20.000 +00:00",
  });
  abs.progress("u1", "loose", {
    duration: 100,
    currentTime: 100,
    isFinished: true,
    finishedAt: 1_700_000_100_000,
    updatedAt: 1_700_000_200_000,
  });
  abs.progress("u1", "asin", { duration: 100, currentTime: 10, updatedAt: 1_700_000_000_000 });
  abs.progress("u1", "isbn", { duration: 100, currentTime: 20, updatedAt: 1_700_000_000_000 });
  abs.progress("u1", "title", { duration: 100, currentTime: 999, updatedAt: 1_700_000_000_000 });
  abs.progress("u1", "amb", { duration: 100, currentTime: 5, updatedAt: 1_700_000_000_000 });
  abs.progress("u1", "none", { duration: 100, currentTime: 5, updatedAt: 1_700_000_000_000 });
  abs.progress("u1", "newer", { duration: 100, currentTime: 11, updatedAt: 1_000_000_000_000 });
  abs.progress("u1", "emma-ep", {
    duration: 100,
    currentTime: 5,
    updatedAt: 1,
    type: "podcastEpisode",
  });
  abs.progress("u2", "emma", { duration: 100, currentTime: 0, updatedAt: 1_700_000_000_000 });
  abs.progress("u3", "emma", { duration: 100, currentTime: 7, updatedAt: 1_700_000_000_000 });
  abs.bookmark("u1", "emma", 12.3, "Nice bit", "2023-01-02 03:04:05.000 +00:00");
  abs.bookmark("u1", "emma", 12.8, "Nice bit", 1_700_000_000_000); // within 1 s, same note: skipped
  abs.bookmark("u1", "emma", 50, "Other", 1_700_000_000_000);
  abs.bookmark("u1", "none", 50, "Lost", 1_700_000_000_000);
  abs.close();
  return path;
}

const counts = () => ({
  progress: (env.opened.sqlite.prepare("SELECT count(*) n FROM progress").get() as { n: number }).n,
  bookmarks: (env.opened.sqlite.prepare("SELECT count(*) n FROM bookmarks").get() as { n: number })
    .n,
  history: (env.opened.sqlite.prepare("SELECT count(*) n FROM play_history").get() as { n: number })
    .n,
  audit: (env.opened.sqlite.prepare("SELECT count(*) n FROM audit_events").get() as { n: number })
    .n,
});

const run = (path: string, over: Partial<Parameters<typeof runAbsImport>[0]> = {}, lib = "Books") =>
  runAbsImport({
    db: env.opened.db,
    absPath: path,
    library: lib,
    userMap: new Map([
      ["alice", "alice_sb"],
      ["bob", "bob_sb"],
    ]),
    apply: false,
    now: () => env.clock.t,
    findUser: (n) => env.svc.users.findByUsername(n) ?? undefined,
    onApplied: (userId, c) =>
      env.svc.audit.append({
        action: "import.abs",
        actorUserId: null,
        targetUserId: userId,
        details: c,
      }),
    ...over,
  });

describe("runAbsImport", () => {
  it("matches, maps and applies idempotently (bookmarks as a JSON array on users)", async () => {
    const { ids, alice } = seedLibrary();
    const path = fixture();
    const before = checksum(path);

    const dry = run(path);
    expect(counts()).toEqual({ progress: 0, bookmarks: 0, history: 0, audit: 0 });
    const u = dry.users.find((x) => x.absUser === "alice");
    expect(u?.matched).toEqual({ path: 3, asin: 1, isbn: 1, title: 1 });
    expect(u?.ambiguous.map((a) => a.title)).toEqual(["Dup"]);
    expect(u?.unmatched.map((a) => a.absPath).sort()).toEqual(["gone/none"]);
    expect(u?.episodesSkipped).toBe(1);
    expect(u?.progress.created).toBe(6);
    expect(u?.bookmarks).toEqual({ created: 2, skipped: 1 });
    expect(dry.users.find((x) => x.absUser === "bob")?.progress.skippedEmpty).toBe(1);
    expect(dry.unmappedUsers).toEqual([{ absUser: "carol", progressRows: 1 }]);

    // An existing newer SoundBucket row is never overwritten.
    env.opened.sqlite
      .prepare(
        "INSERT INTO progress (user_id, target_type, target_id, position_ms, duration_ms, is_finished, client_updated_at, server_updated_at) VALUES (?, 'book', ?, 1, 100000, 0, ?, 1)",
      )
      .run(alice.id, ids.newer, 2_000_000_000_000);

    const applied = run(path, { apply: true });
    expect(applied.applied).toBe(true);
    expect(applied.users.find((x) => x.absUser === "alice")?.progress).toMatchObject({
      created: 5,
      skippedNewer: 1,
    });
    const row = (id: string) =>
      env.opened.sqlite
        .prepare("SELECT * FROM progress WHERE user_id = ? AND target_id = ?")
        .get(alice.id, id) as Record<string, number | string | null>;
    expect(row(ids.emma)).toMatchObject({
      position_ms: 42_500,
      duration_ms: 100_000,
      is_finished: 0,
      client_updated_at: Date.UTC(2023, 10, 14, 22, 13, 20),
      device_id: "abs-import",
    });
    expect(row(ids.loose)).toMatchObject({
      is_finished: 1,
      finished_at: 1_700_000_100_000,
      position_ms: 100_000,
    });
    expect(row(ids.title)).toMatchObject({ position_ms: 100_000 }); // clamped to the item duration
    expect(row(ids.newer)).toMatchObject({
      position_ms: 1,
      client_updated_at: 2_000_000_000_000,
    });
    expect(row(ids.amb1)).toBeUndefined();
    const bms = env.opened.sqlite
      .prepare(
        "SELECT position_ms, note, created_at FROM bookmarks WHERE user_id = ? ORDER BY position_ms",
      )
      .all(alice.id);
    expect(bms).toEqual([
      { position_ms: 12_300, note: "Nice bit", created_at: Date.UTC(2023, 0, 2, 3, 4, 5) },
      { position_ms: 50_000, note: "Other", created_at: 1_700_000_000_000 },
    ]);
    expect(counts().history).toBe(0);
    expect(counts().audit).toBe(2); // one import.abs event per mapped user

    // Re-running --apply changes nothing.
    const snapshot = JSON.stringify(
      env.opened.sqlite.prepare("SELECT * FROM progress ORDER BY user_id, target_id").all(),
    );
    const again = run(path, { apply: true });
    expect(again.totals).toMatchObject({
      progressCreated: 0,
      progressUpdated: 0,
      bookmarksCreated: 0,
    });
    expect(
      JSON.stringify(
        env.opened.sqlite.prepare("SELECT * FROM progress ORDER BY user_id, target_id").all(),
      ),
    ).toBe(snapshot);
    expect(counts().bookmarks).toBe(2);

    expect(checksum(path)).toBe(before);
    expect(JSON.stringify(applied)).not.toContain(SECRET);
  });

  it("applies a path match through --prefix-strip", () => {
    seedLibrary();
    const path = join(dir, "abs2.sqlite");
    const abs = createAbsDb(path, { bookmarks: "none" }, [
      { id: "emma", title: "x", relPath: "/mnt/audio/Austen/Emma" },
    ]);
    abs.progress("u1", "emma", { duration: 1, currentTime: 1, updatedAt: 1_700_000_000_000 });
    abs.close();
    expect(run(path).users[0]?.unmatched).toHaveLength(1);
    expect(run(path, { prefixStrip: "/mnt/audio" }).users[0]?.matched.path).toBe(1);
  });

  it("fails cleanly on preconditions and schema problems", () => {
    // No visible items.
    env.svc.libraries.create({ name: "Empty", kind: "book", prefix: "empty/" });
    env.svc.users.create({ username: "alice_sb", passwordHash: "x", isAdmin: false });
    env.svc.users.create({ username: "bob_sb", passwordHash: "x", isAdmin: false });
    const path = fixture();
    expect(() => run(path, {}, "Empty")).toThrow(/run a scan first/);
    seedLibrary_ok();
    expect(() => run(path, {}, "Nope")).toThrow(/no such library/);
    expect(() => run(path, { userMap: new Map([["alice", "ghost"]]) })).toThrow(
      /no such SoundBucket user/,
    );
    const bad = join(dir, "bad.sqlite");
    createAbsDb(
      bad,
      { bookmarks: "none", omit: { table: "libraryItems", column: "relPath" } },
      [],
    ).close();
    try {
      run(bad);
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(AbsImportError);
      expect((e as AbsImportError).kind).toBe("schema");
      expect((e as Error).message).toContain("libraryItems.relPath");
    }
    const two = join(dir, "two.sqlite");
    createAbsDb(two, { bookmarks: "none", twoLibraries: true }, []).close();
    expect(() => run(two)).toThrow(/--abs-library/);
    expect(() => run(join(dir, "missing.sqlite"))).toThrow(/cannot open/);
  });
});

function seedLibrary_ok() {
  const lib =
    env.svc.libraries.list().find((l) => l.name === "Books") ??
    env.svc.libraries.create({ name: "Books", kind: "book", prefix: "books/" });
  seedBook(env, {
    libraryId: lib.id,
    sourceKey: "books/A/B/",
    title: "B",
    files: [{ key: "books/A/B/f.mp3", size: 1 }],
  });
}

describe("import-abs CLI", () => {
  it("dry-runs by default, applies with --apply, writes a report and exits with the right codes", async () => {
    const o = openDatabase(join(dir, "soundbucket.db"));
    migrate(o.db);
    const cliEnv: AuthEnv = { opened: o, clock: { t: 1_800_000_000_000 } } as never;
    const lib = env.svc.libraries; // unused; the CLI DB is separate
    void lib;
    const libRow = o.sqlite
      .prepare(
        "INSERT INTO libraries (id, name, kind, prefix, created_at, updated_at) VALUES ('L1', 'Books', 'book', 'books/', 1, 1) RETURNING id",
      )
      .get() as { id: string };
    o.sqlite
      .prepare(
        "INSERT INTO users (id, username, password_hash, is_admin, password_changed_at, created_at, updated_at) VALUES ('U1', 'alice_sb', 'x', 0, 1, 1, 1)",
      )
      .run();
    const ids = seedBook(cliEnv, {
      libraryId: libRow.id,
      sourceKey: "books/Austen/Emma/",
      title: "Emma",
      files: [{ key: "books/Austen/Emma/f.mp3", size: 1, durationMs: 100_000 }],
    });
    o.close();

    const path = join(dir, "abs3.sqlite");
    const abs = createAbsDb(path, { bookmarks: "json" }, [
      { id: "emma", title: "Emma", relPath: "Austen/Emma" },
    ]);
    abs.progress("u1", "emma", { duration: 100, currentTime: 30, updatedAt: 1_700_000_000_000 });
    abs.close();
    const sum = checksum(path);

    const cli = async (args: string[]) => {
      const out: string[] = [];
      const err: string[] = [];
      const code = await runCli(args, {
        out: (l) => out.push(l),
        err: (l) => err.push(l),
        env: {
          SB_DATA_DIR: dir,
          SB_S3_ENDPOINT: "http://127.0.0.1:9",
          SB_S3_BUCKET: "media",
          SB_S3_ACCESS_KEY_ID: "x",
          SB_S3_SECRET_ACCESS_KEY: "y",
          SB_SECRET_KEY: "insecure-test-key-do-not-use-in-prod-0123456789",
          SB_PUBLIC_URL: "https://sb.example.test",
          SB_BACKUP_TARGET: "local",
        },
      });
      return { code, out: out.join("\n"), err: err.join("\n") };
    };
    const count = () => {
      const d = openDatabase(join(dir, "soundbucket.db"));
      try {
        return {
          progress: (d.sqlite.prepare("SELECT count(*) n FROM progress").get() as { n: number }).n,
          audit: (
            d.sqlite
              .prepare("SELECT count(*) n FROM audit_events WHERE action = 'import.abs'")
              .get() as { n: number }
          ).n,
        };
      } finally {
        d.close();
      }
    };
    const base = ["import-abs", "--db", path, "--library", "Books", "--user-map", "alice=alice_sb"];

    const dry = await cli(base);
    expect(dry.code).toBe(0);
    expect(dry.out).toContain("DRY RUN");
    expect(count()).toEqual({ progress: 0, audit: 0 });

    const reportFile = join(dir, "report.json");
    const applied = await cli([...base, "--apply", "--report", reportFile]);
    expect(applied.code).toBe(0);
    expect(applied.out).toContain("APPLIED");
    expect(count()).toEqual({ progress: 1, audit: 1 });
    expect(JSON.parse(readFileSync(reportFile, "utf8")).totals.progressCreated).toBe(1);
    const again = await cli([...base, "--apply"]);
    expect(again.code).toBe(0);
    expect(count().progress).toBe(1);
    expect(checksum(path)).toBe(sum);
    void ids;

    expect(
      (await cli(["import-abs", "--db", path, "--library", "Nope", "--user-map", "alice=alice_sb"]))
        .code,
    ).toBe(1);
    expect(
      (await cli(["import-abs", "--db", path, "--library", "Books", "--user-map", "bad"])).code,
    ).toBe(2);
    const broken = join(dir, "broken.sqlite");
    writeFileSync(broken, "");
    expect(
      (
        await cli([
          "import-abs",
          "--db",
          broken,
          "--library",
          "Books",
          "--user-map",
          "alice=alice_sb",
        ])
      ).code,
    ).toBe(2);
    void sql;
  });
});
