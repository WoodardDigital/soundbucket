import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { restoreBackup } from "../../src/backup/restore.js";
import { BackupService } from "../../src/backup/service.js";
import { LocalBackupStore } from "../../src/backup/store.js";
import { runCli } from "../../src/cli.js";
import { checkDatabaseFile } from "../../src/db/check.js";
import { openDatabase } from "../../src/db/client.js";
import { migrate } from "../../src/db/migrate.js";
import { createSilentLogger } from "../../src/lib/logger.js";
import { createMetrics } from "../../src/metrics.js";
import { checksum, createAbsDb } from "../helpers/abs-fixture.js";
import {
  feedXml,
  makePodcastEnv,
  makePodcastFixtures,
  type PodcastEnv,
  Publisher,
} from "../helpers/podcast-env.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sb-pabs-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const ENV = (d: string) => ({
  SB_DATA_DIR: d,
  SB_S3_ENDPOINT: "http://127.0.0.1:9",
  SB_S3_BUCKET: "media",
  SB_S3_ACCESS_KEY_ID: "x",
  SB_S3_SECRET_ACCESS_KEY: "y",
  SB_SECRET_KEY: "insecure-test-key-do-not-use-in-prod-0123456789",
  SB_PUBLIC_URL: "https://sb.example.test",
  SB_BACKUP_TARGET: "local",
});

function seedDb(d: string) {
  const o = openDatabase(join(d, "soundbucket.db"));
  migrate(o.db);
  const q = (s: string) => o.sqlite.prepare(s).run();
  q(
    "INSERT INTO libraries (id, name, kind, prefix, created_at, updated_at) VALUES ('P1', 'Shows', 'podcast', 'podcasts/', 1, 1)",
  );
  q(
    "INSERT INTO libraries (id, name, kind, prefix, created_at, updated_at) VALUES ('B1', 'Books', 'book', 'books/', 1, 1)",
  );
  q(
    "INSERT INTO users (id, username, password_hash, is_admin, password_changed_at, created_at, updated_at) VALUES ('U1', 'alice_sb', 'x', 0, 1, 1, 1)",
  );
  q(
    "INSERT INTO users (id, username, password_hash, is_admin, password_changed_at, created_at, updated_at) VALUES ('U2', 'bob_sb', 'x', 0, 1, 1, 1)",
  );
  return o;
}

describe("import-abs --podcast-library", () => {
  const cli = async (d: string, args: string[]) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runCli(args, {
      out: (l) => out.push(l),
      err: (l) => err.push(l),
      env: ENV(d),
    });
    return { code, out: out.join("\n"), err: err.join("\n") };
  };

  it("dry-runs by default, creates the subscription on apply, follows for mapped users, is idempotent and makes no network request", async () => {
    seedDb(dir).close();
    const path = join(dir, "abs.sqlite");
    const abs = createAbsDb(
      path,
      {
        bookmarks: "json",
        extraPodcasts: [
          { id: "pod2", title: "No Feed Show", feedUrl: null },
          { id: "pod3", title: "Broken Feed", feedUrl: "ftp://nope.example.test/feed" },
        ],
      },
      [],
    );
    // two podcast episode progress rows: still skipped and counted
    abs.progress("u1", "ep1", {
      duration: 100,
      currentTime: 10,
      updatedAt: 1_700_000_000_000,
      type: "podcastEpisode",
    });
    abs.progress("u2", "ep2", {
      duration: 100,
      currentTime: 10,
      updatedAt: 1_700_000_000_000,
      type: "podcastEpisode",
    });
    abs.close();
    const sum = checksum(path);
    const base = [
      "import-abs",
      "--db",
      path,
      "--podcast-library",
      "Shows",
      "--user-map",
      "alice=alice_sb",
      "--user-map",
      "bob=bob_sb",
    ];

    // a socket spy: the importer must not touch the network at all
    let sockets = 0;
    const orig = net.Socket.prototype.connect;
    net.Socket.prototype.connect = function (this: net.Socket, ...a: unknown[]) {
      sockets++;
      return (orig as (...x: unknown[]) => unknown).apply(this, a) as never;
    } as never;
    try {
      const count = () => {
        const d = openDatabase(join(dir, "soundbucket.db"));
        try {
          return d.sqlite
            .prepare(
              "SELECT (SELECT count(*) FROM podcasts) pods, (SELECT count(*) FROM podcast_follows) follows, (SELECT count(*) FROM audit_events WHERE action = 'import.abs') audit",
            )
            .get();
        } finally {
          d.close();
        }
      };
      const dry = await cli(dir, base);
      expect(dry.code, dry.err).toBe(0);
      expect(dry.out).toContain("DRY RUN");
      expect(dry.out).toContain("would create: Some Show (feeds.example.test)");
      expect(dry.out).toContain("skipped: No Feed Show (no feed URL)");
      expect(dry.out).toContain("skipped: Broken Feed");
      expect(dry.out).toContain("podcast episode progress skipped: 2");
      expect(dry.out).not.toContain("SECRET-FEED-TOKEN"); // feed URLs are secrets: host only
      expect(count()).toEqual({ pods: 0, follows: 0, audit: 0 });

      const reportFile = join(dir, "report.json");
      const applied = await cli(dir, [...base, "--apply", "--report", reportFile]);
      expect(applied.code, applied.err).toBe(0);
      expect(applied.out).toContain("APPLIED");
      expect(count()).toEqual({ pods: 1, follows: 2, audit: 2 });
      const report = JSON.parse(readFileSync(reportFile, "utf8"));
      expect(report).toMatchObject({
        created: 1,
        existing: 0,
        followsCreated: 2,
        episodeProgressSkipped: 2,
      });
      expect(report.skipped.map((s: { reason: string }) => s.reason)).toEqual([
        "no_feed_url",
        "invalid_feed_url",
      ]);
      expect(JSON.stringify(report)).not.toContain("SECRET-FEED-TOKEN");

      const d = openDatabase(join(dir, "soundbucket.db"));
      const row = d.sqlite
        .prepare(
          "SELECT i.title, i.kind, i.library_id, i.source_key, p.* FROM podcasts p JOIN items i ON i.id = p.item_id",
        )
        .get() as Record<string, unknown>;
      expect(row).toMatchObject({
        title: "Some Show",
        kind: "podcast",
        library_id: "P1",
        storage_mode: "stream",
        feed_status: "pending",
      });
      expect(String(row.source_key)).toMatch(/^feed:[0-9a-f]{32}$/);
      expect(row.next_poll_at).toBeGreaterThan(0);
      expect(row.feed_url).toBe("https://feeds.example.test/some-show.xml?token=SECRET-FEED-TOKEN"); // stored for the poller
      expect(d.sqlite.prepare("SELECT count(*) n FROM episodes").get()).toEqual({ n: 0 });
      d.close();

      const again = await cli(dir, [...base, "--apply"]);
      expect(again.code, again.err).toBe(0);
      expect(again.out).toContain("existing: Some Show");
      expect(count()).toEqual({ pods: 1, follows: 2, audit: 4 });
    } finally {
      net.Socket.prototype.connect = orig;
    }
    expect(sockets).toBe(0);
    expect(checksum(path)).toBe(sum); // the ABS database is opened read-only
  });

  it("refuses --library that is not an audiobook library and --podcast-library that is not a podcast library, naming both, before touching anything", async () => {
    const o = seedDb(dir);
    for (const [id, name, kind] of [
      ["S1", "Sermons", "sermon"],
      ["M1", "Tunes", "music"],
    ] as const) {
      o.sqlite
        .prepare(
          "INSERT INTO libraries (id, name, kind, prefix, created_at, updated_at) VALUES (?, ?, ?, ?, 1, 1)",
        )
        .run(id, name, kind, `${name.toLowerCase()}/`);
    }
    o.close();
    const path = join(dir, "abs.sqlite");
    createAbsDb(path, { bookmarks: "json" }, []).close();
    const um = ["--user-map", "alice=alice_sb"];
    const cases: [string, string, string][] = [
      ["--library", "Sermons", "library Sermons is a sermons library, not an audiobook library"],
      ["--library", "Tunes", "library Tunes is a music library, not an audiobook library"],
      ["--library", "Shows", "library Shows is a podcast library, not an audiobook library"],
      [
        "--podcast-library",
        "Books",
        "library Books is an audiobook library, not a podcast library",
      ],
    ];
    for (const [flag, lib, text] of cases) {
      const r = await cli(dir, ["import-abs", "--db", path, flag, lib, ...um, "--apply"]);
      expect(r.code).toBe(1);
      expect(r.err).toContain(text);
      expect(r.out).toBe("");
    }
    // a wrong podcast library stops a combined run before the (valid) book import applies anything
    const both = await cli(dir, [
      "import-abs",
      "--db",
      path,
      "--library",
      "Books",
      "--podcast-library",
      "Sermons",
      ...um,
      "--apply",
    ]);
    expect(both.code).toBe(1);
    expect(both.out).toBe("");
    expect(both.err).toContain("library Sermons is a sermons library, not a podcast library");
  });

  it("books and podcasts import together; a book library is refused as a podcast library; one of the two flags is required", async () => {
    seedDb(dir).close();
    const path = join(dir, "abs.sqlite");
    createAbsDb(path, { bookmarks: "json" }, []).close();
    const um = ["--user-map", "alice=alice_sb"];
    const wrong = await cli(dir, ["import-abs", "--db", path, "--podcast-library", "Books", ...um]);
    expect(wrong.code).not.toBe(0);
    expect(wrong.err).toContain("not a podcast library");
    const none = await cli(dir, ["import-abs", "--db", path, ...um]);
    expect(none.code).not.toBe(0);
    expect(none.err).toContain("--library or --podcast-library");
    const unknown = await cli(dir, [
      "import-abs",
      "--db",
      path,
      "--podcast-library",
      "Nope",
      ...um,
    ]);
    expect(unknown.code).not.toBe(0);
    const noUser = await cli(dir, ["import-abs", "--db", path, "--podcast-library", "Shows"]);
    expect(noUser.code).not.toBe(0);
  });
});

describe("backup then restore", () => {
  let pub: Publisher;
  let pe: PodcastEnv | undefined;
  afterEach(async () => {
    await pub?.close();
    if (pe) {
      await pe.pods.idle().catch(() => undefined);
      pe.cleanup();
      rmSync(pe.dataDir, { recursive: true, force: true });
      pe = undefined;
    }
  });

  it("keeps podcasts, episodes, follows and progress, and a following poll keeps the episode ids", async () => {
    const fx = makePodcastFixtures();
    pub = await new Publisher().start();
    pub.file("/a.mp3", fx.mp3);
    pe = makePodcastEnv();
    const e = pe;
    const w = await e.world();
    const items = [1, 2, 3].map((n) => ({
      guid: `g${n}`,
      title: `Ep ${n}`,
      pubDate: e.clock.t - n * 86_400_000,
      url: pub.url("/a.mp3"),
      duration: "0:03",
    }));
    pub.feed("/feed.xml", () => feedXml({ title: "Backed Up", items }));
    const add = await e.api.post(
      "/api/podcasts",
      { libraryId: w.lib.id, feedUrl: pub.url("/feed.xml") },
      { cookie: w.cookies.libAdmin },
    );
    expect(add.statusCode, add.body).toBe(201);
    const showId = add.json().id as string;
    await e.api.put(`/api/podcasts/${showId}/follow`, {}, { cookie: w.cookies.listener });
    const epRows = e.opened.sqlite.prepare("SELECT id, guid FROM episodes ORDER BY guid").all() as {
      id: string;
      guid: string;
    }[];
    await e.api.put(
      `/api/progress/episodes/${epRows[0]?.id}`,
      {
        positionMs: 1234,
        durationMs: 3000,
        isFinished: false,
        clientUpdatedAt: e.clock.t,
        deviceId: "d",
      },
      { cookie: w.cookies.listener },
    );

    const stored = join(dir, "backups");
    const store = new LocalBackupStore(stored);
    const service = new BackupService({
      sqlite: e.opened.sqlite,
      store,
      logger: createSilentLogger(),
      metrics: createMetrics({ version: "t", dbPath: "/nope" }),
      now: () => new Date(),
      tmpDir: join(dir, "tmp"),
      appVersion: "test",
      retention: { recent: 5, weekly: 1, monthly: 1 },
    });
    const made = await service.create("podcast-test");
    expect(made.name).toBeTruthy();

    const target = join(dir, "restored", "soundbucket.db");
    await restoreBackup({
      store,
      dbPath: target,
      tmpDir: join(dir, "restore-tmp"),
      force: false,
      logger: createSilentLogger(),
    });
    const check = checkDatabaseFile(target);
    expect(check.ok, check.problems.join()).toBe(true);
    expect(check.tableCounts).toMatchObject({ podcasts: 1, episodes: 3, podcast_follows: 2 });
    expect(check.tableCounts.progress).toBe(1);
    expect(check.tableCounts.podcast_search).toBeGreaterThan(0);

    // open the restored database and let the poller run over it: ids are kept
    const restored = openDatabase(target);
    const ids = restored.sqlite.prepare("SELECT id, guid FROM episodes ORDER BY guid").all() as {
      id: string;
      guid: string;
    }[];
    expect(ids).toEqual(epRows);
    restored.close();
    // (the live env polls the same feed with a new episode; ids of existing ones must not change)
    items.unshift({
      guid: "g0",
      title: "Ep 0",
      pubDate: e.clock.t,
      url: pub.url("/a.mp3"),
      duration: "0:03",
    });
    e.clock.t += 2 * 3_600_000;
    await e.pods.runPass();
    const after = e.opened.sqlite.prepare("SELECT id, guid FROM episodes ORDER BY guid").all() as {
      id: string;
      guid: string;
    }[];
    expect(after.filter((r) => r.guid !== "g0")).toEqual(epRows);
    expect(after).toHaveLength(4);
  });
});
