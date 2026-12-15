import { sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseLibraryConfig } from "../../src/drive/lib-config.js";
import { DriveSyncError } from "../../src/drive/sync.js";
import { type DriveMediaEnv, makeDriveMediaEnv } from "../helpers/drive-media-env.js";

const OK_PROBE = async () => ({
  ok: true as const,
  result: {
    durationMs: 60_000,
    bitrate: 32_000,
    codec: "mp3",
    sampleRate: 22_050,
    channels: 1,
    tags: {},
    chapters: [],
    attachedPicStream: null,
  },
});

let e: DriveMediaEnv;
beforeEach(async () => {
  e = await makeDriveMediaEnv({ probeFile: OK_PROBE as never });
});
afterEach(async () => {
  await e.cleanup();
});

const keys = (libraryId: string): string[] =>
  e.opened.db
    .all<{ key: string }>(
      sql`SELECT key FROM files WHERE library_id = ${libraryId} AND missing_since IS NULL ORDER BY key`,
    )
    .map((r) => r.key);

const rel = (libraryId: string) => (k: string) => k.slice(`drive/${libraryId}/`.length);

async function seeded() {
  const root = e.fake.addFolder("Audio");
  const a = e.fake.addFolder("Author A", { parents: [root.id] });
  const b1 = e.fake.addFolder("Book One", { parents: [a.id] });
  const f1 = e.fake.addFile("01.mp3", "x".repeat(100), { parents: [b1.id] });
  const f2 = e.fake.addFile("02.mp3", "y".repeat(120), { parents: [b1.id] });
  const alice = await e.user("alice");
  const lib = await e.library(alice, root);
  expect(lib.res.statusCode).toBe(201);
  await e.scans.idle();
  return { root, a, b1, f1, f2, alice, lib };
}

describe("Drive libraries: model and first scan", () => {
  it("creates a gdrive library with a virtual prefix and no secrets, scans it, makes zero S3 calls", async () => {
    const { lib, alice } = await seeded();
    const row = e.opened.db.all<Record<string, unknown>>(
      sql`SELECT * FROM libraries WHERE id = ${lib.id}`,
    )[0] as Record<string, unknown>;
    expect(row.storage_type).toBe("gdrive");
    expect(row.prefix).toBe(`drive/${lib.id}/`);
    expect(row.bucket).toBeNull();
    expect(row.owner_user_id).toBe(alice.account.id);
    expect(JSON.stringify(row)).not.toMatch(/ya29|refresh|secret/i);
    expect(parseLibraryConfig(row.storage_config_json as string).rootName).toBe("Audio");
    expect(keys(lib.id).map(rel(lib.id))).toEqual([
      "Author A/Book One/01.mp3",
      "Author A/Book One/02.mp3",
    ]);
    expect(e.s3Calls).toEqual([]);
    const items = e.opened.db.all<{ n: number }>(
      sql`SELECT COUNT(*) n FROM items WHERE library_id = ${lib.id}`,
    );
    expect(items[0]?.n).toBe(1);
    // Browse shows it, flagged as Drive; nothing in the response names a folder id or Google URL.
    const list = await e.api.get("/api/libraries", { cookie: alice.cookie });
    expect(list.json().libraries[0].storageType).toBe("gdrive");
    expect(list.body).not.toMatch(/googleapis|fld[0-9a-f]{8}|ya29/);
    // Drive libraries never appear in S3 quotas.
    const me = (await e.api.get("/api/me", { cookie: alice.cookie })).json();
    expect(me.quota?.libraries ?? 0).toBe(0);
  });

  it("is invisible to others (404) and visible to admins; a user cannot name another's connection", async () => {
    const { lib } = await seeded();
    const bob = await e.user("bob");
    const admin = await e.user("root", { admin: true });
    expect(
      (await e.api.get(`/api/libraries/${lib.id}/drive`, { cookie: bob.cookie })).statusCode,
    ).toBe(404);
    expect(
      (await e.api.get(`/api/libraries/${lib.id}/drive`, { cookie: admin.cookie })).statusCode,
    ).toBe(200);
    expect(
      (await e.api.delete(`/api/libraries/${lib.id}`, { cookie: bob.cookie })).statusCode,
    ).toBe(404);
    const stolen = await e.api.post(
      "/api/libraries",
      {
        name: "Mine",
        kind: "book",
        source: { type: "gdrive", connectionId: lib.connectionId, folder: "abcdefghij12" },
      },
      { cookie: bob.cookie },
    );
    expect(stolen.statusCode).toBe(404);
  });

  it("enforces the Drive cap without touching max_libraries, and refuses the My Drive root", async () => {
    const { root, alice, lib } = await seeded();
    e.opened.db.run(sql`UPDATE users SET max_drive_libraries = 1 WHERE id = ${alice.account.id}`);
    const second = await e.api.post(
      "/api/libraries",
      {
        name: "Second",
        kind: "book",
        source: { type: "gdrive", connectionId: lib.connectionId, folder: root.id },
      },
      { cookie: alice.cookie },
    );
    expect(second.statusCode).toBe(409);
    expect(second.json().error.code).toBe("drive_limit");
    e.opened.db.run(sql`UPDATE users SET max_drive_libraries = 5 WHERE id = ${alice.account.id}`);
    const mine = await e.api.post(
      "/api/libraries",
      {
        name: "Whole",
        kind: "book",
        source: { type: "gdrive", connectionId: lib.connectionId, folder: "root" },
      },
      { cookie: alice.cookie },
    );
    expect(mine.json().error.code).toBe("drive_folder_not_allowed");
  });

  it("rule 4: an edited credential_id never falls back to another user's credential", async () => {
    const { lib } = await seeded();
    const bob = await e.user("bob");
    const bobsLib = await e.library(bob, e.fake.addFolder("Bob"), "Bob Books");
    await e.scans.idle();
    e.opened.db.run(
      sql`UPDATE libraries SET credential_id = (SELECT credential_id FROM libraries WHERE id = ${bobsLib.id}) WHERE id = ${lib.id}`,
    );
    const before = e.fake.requests.length;
    const run = e.scans.start({ id: lib.id }, { trigger: "manual" }).run;
    await e.scans.idle();
    expect(e.scans.get(lib.id, run.id)?.status).toBe("failed");
    expect(e.fake.requests.length).toBe(before);
  });
});

describe("incremental scans", () => {
  const changesCalls = () => e.fake.count("GET", /\/drive\/v3\/changes$/);

  it("costs exactly one changes.list when nothing changed", async () => {
    const { lib } = await seeded();
    const before = changesCalls();
    const listsBefore = e.fake.count("GET", /\/drive\/v3\/files$/);
    await e.runtime.pollOnce(e.runtime.libraryRow(lib.id) as never, e.scans);
    expect(changesCalls() - before).toBe(1);
    expect(e.fake.count("GET", /\/drive\/v3\/files$/)).toBe(listsBefore);
    expect(e.scans.busy()).toBe(false);
  });

  it("add, rename, move, trash and restore reach the DB the same as a full scan", async () => {
    const { root, a, b1, lib } = await seeded();
    const row = () => e.runtime.libraryRow(lib.id) as never;
    const poll = async () => {
      await e.runtime.pollOnce(row(), e.scans);
      await e.scans.idle();
    };
    const live = () => keys(lib.id).map(rel(lib.id));
    const tree = () => [...e.runtime.sync.tree(lib.id, root.id).files.keys()].sort();
    e.fake.addFile("03.mp3", "z".repeat(90), { parents: [b1.id] });
    await poll();
    expect(live()).toContain("Author A/Book One/03.mp3");
    // A new book, then renamed, then moved under another author: the scanner follows each step.
    const b2 = e.fake.addFolder("Book Two", { parents: [a.id] });
    e.fake.addFile("a.mp3", "p".repeat(80), { parents: [b2.id] });
    e.fake.addFile("b.mp3", "q".repeat(81), { parents: [b2.id] });
    await poll();
    expect(live()).toContain("Author A/Book Two/a.mp3");
    e.fake.rename(b2.id, "Book Deux");
    await poll();
    expect(live()).toContain("Author A/Book Deux/b.mp3");
    expect(live()).not.toContain("Author A/Book Two/b.mp3");
    const other = e.fake.addFolder("Author B", { parents: [root.id] });
    e.fake.move(b2.id, other.id);
    await poll();
    expect(live()).toContain("Author B/Book Deux/a.mp3");
    // Trash a file and bring it back (a whole-book trash is the Phase 2 mass-missing guard's case).
    const third = [...e.fake.files.values()].find((f) => f.name === "03.mp3") as { id: string };
    e.fake.trash(third.id);
    await poll();
    expect(live()).not.toContain("Author A/Book One/03.mp3");
    e.fake.restore(third.id);
    await poll();
    expect(live()).toContain("Author A/Book One/03.mp3");
    // The cache after the feed equals the cache after a full listing, and the DB matches both.
    const viaChanges = tree();
    expect(live()).toEqual(viaChanges);
    await e.runtime.sync.full({
      libraryId: lib.id,
      credentialId: credentialOf(lib.id),
      rootId: root.id,
      driveId: null,
    });
    expect(tree()).toEqual(viaChanges);
  });

  const credentialOf = (libraryId: string) =>
    e.opened.db.all<{ c: string }>(
      sql`SELECT credential_id c FROM libraries WHERE id = ${libraryId}`,
    )[0]?.c as string;

  it("ignores changes outside the root and follows a folder that moves out of it", async () => {
    const { b1, lib, root } = await seeded();
    const elsewhere = e.fake.addFolder("Elsewhere");
    e.fake.addFile("noise.mp3", "n", { parents: [elsewhere.id] });
    await e.runtime.pollOnce(e.runtime.libraryRow(lib.id) as never, e.scans);
    await e.scans.idle();
    expect(keys(lib.id).length).toBe(2);
    e.fake.move(b1.id, elsewhere.id);
    await e.runtime.pollOnce(e.runtime.libraryRow(lib.id) as never, e.scans);
    await e.scans.idle();
    expect(e.runtime.sync.tree(lib.id, root.id).files.size).toBe(0);
  });

  describe("change-feed removals and the missing-files guard", () => {
    async function withBigFolder() {
      const base = await seeded();
      const big = e.fake.addFolder("Big Series", { parents: [base.root.id] });
      for (let i = 0; i < 25; i++) {
        e.fake.addFile(`${String(i).padStart(2, "0")}.mp3`, `d${i}`.repeat(10 + i), {
          parents: [big.id],
        });
      }
      await e.runtime.pollOnce(e.runtime.libraryRow(base.lib.id) as never, e.scans);
      await e.scans.idle();
      expect(keys(base.lib.id).length).toBe(27);
      return { ...base, big };
    }
    // The test clock is frozen and runs order by start time, so the run under test must start later
    // than the seeding runs or `lastRun` could return one of those instead.
    const lastRun = (libraryId: string) => e.scans.lastRun(libraryId);
    const later = () => {
      e.clock.t += 60_000;
    };

    it("a folder moved out of the root is removed even when it is most of a scoped scan", async () => {
      const { big, lib } = await withBigFolder();
      const elsewhere = e.fake.addFolder("Elsewhere");
      e.fake.move(big.id, elsewhere.id);
      later();
      await e.runtime.pollOnce(e.runtime.libraryRow(lib.id) as never, e.scans);
      await e.scans.idle();
      expect(lastRun(lib.id)?.status).toBe("ok");
      expect(keys(lib.id).map(rel(lib.id))).toEqual([
        "Author A/Book One/01.mp3",
        "Author A/Book One/02.mp3",
      ]);
    });

    it("a trashed folder is removed the same way", async () => {
      const { big, lib } = await withBigFolder();
      e.fake.trash(big.id);
      later();
      await e.runtime.pollOnce(e.runtime.libraryRow(lib.id) as never, e.scans);
      await e.scans.idle();
      expect(lastRun(lib.id)?.status).toBe("ok");
      expect(keys(lib.id).length).toBe(2);
    });

    it("still refuses when the listing is empty without change-feed evidence", async () => {
      const { big, lib, root } = await withBigFolder();
      const elsewhere = e.fake.addFolder("Elsewhere");
      e.fake.move(big.id, elsewhere.id);
      const row = e.runtime.libraryRow(lib.id) as never;
      // The feed batch is consumed by a sync nobody turns into a scan: no evidence reaches the scan.
      await e.runtime.sync.incremental({
        libraryId: lib.id,
        credentialId: credentialOf(lib.id),
        rootId: root.id,
        driveId: null,
      });
      later();
      e.scans.startScoped(row, ["Big Series/"], { trigger: "poll" });
      await e.scans.idle();
      const run = lastRun(lib.id);
      expect(run?.status).toBe("failed");
      expect(run?.error).toMatch(/refusing to mark 25 of 25/);
      expect(run?.errorCode).toBe("missing_guard");
      expect(keys(lib.id).length).toBe(27);
    });
  });

  it("falls back to a full run when the page token has expired", async () => {
    const { b1, lib } = await seeded();
    e.fake.expireChangeTokens();
    e.fake.addFile("04.mp3", "q", { parents: [b1.id] });
    const lists = e.fake.count("GET", /\/drive\/v3\/files$/);
    await e.runtime.pollOnce(e.runtime.libraryRow(lib.id) as never, e.scans);
    await e.scans.idle();
    expect(e.fake.count("GET", /\/drive\/v3\/files$/)).toBeGreaterThan(lists);
    expect(keys(lib.id).map(rel(lib.id))).toContain("Author A/Book One/04.mp3");
  });

  it("refuses with too_large and changes nothing", async () => {
    const { root, b1, lib } = await seeded();
    e.fake.addFile("05.mp3", "q", { parents: [b1.id] });
    const sync = e.runtime.sync;
    const target = {
      libraryId: lib.id,
      credentialId: credentialOf(lib.id),
      rootId: root.id,
      driveId: null,
    };
    const small = (await import("../../src/drive/sync.js")).createDriveSync({
      db: e.opened.db,
      api: e.drive.api,
      maxFiles: 2,
      now: Date.now,
    });
    await expect(small.full(target)).rejects.toBeInstanceOf(DriveSyncError);
    expect(sync.tree(lib.id, root.id).files.size).toBe(2);
  });

  it("persists the page token only with the committed cache", async () => {
    const { b1, lib } = await seeded();
    const tok = () =>
      e.opened.db.all<{ t: string }>(
        sql`SELECT start_page_token t FROM drive_sync_state WHERE library_id = ${lib.id}`,
      )[0]?.t;
    const t0 = tok();
    e.fake.addFile("06.mp3", "q", { parents: [b1.id] });
    // The feed fails: the token must not move and nothing is half applied.
    e.fake.faults.push({ match: /GET \/drive\/v3\/changes$/, status: 500, times: 10 });
    await e.runtime.pollOnce(e.runtime.libraryRow(lib.id) as never, e.scans);
    expect(tok()).toBe(t0);
    e.fake.faults.length = 0;
    await e.runtime.pollOnce(e.runtime.libraryRow(lib.id) as never, e.scans);
    await e.scans.idle();
    expect(tok()).not.toBe(t0);
    expect(keys(lib.id).map(rel(lib.id))).toContain("Author A/Book One/06.mp3");
  });
});
