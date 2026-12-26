import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { guardLibraryDelete } from "../../src/app.js";
import { pruneLocalSnapshots, writeLocalSnapshot } from "../../src/backup/premigrate.js";
import { openDatabase } from "../../src/db/client.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sb-snap-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("local snapshots", () => {
  it("keeps only the newest three of a label and leaves other files alone", () => {
    const b = join(dir, "backups");
    mkdirSync(b);
    for (let d = 1; d <= 5; d++) {
      writeFileSync(join(b, `pre-migrate-2026-01-0${d}T00-00-00-000Z.sqlite`), "x");
    }
    writeFileSync(join(b, "pre-library-delete-2026-01-01T00-00-00-000Z.sqlite"), "x");
    writeFileSync(join(b, "soundbucket-2026-01-01.tar.zst"), "x");
    pruneLocalSnapshots(b, "pre-migrate", 3);
    expect(readdirSync(b).sort()).toEqual([
      "pre-library-delete-2026-01-01T00-00-00-000Z.sqlite",
      "pre-migrate-2026-01-03T00-00-00-000Z.sqlite",
      "pre-migrate-2026-01-04T00-00-00-000Z.sqlite",
      "pre-migrate-2026-01-05T00-00-00-000Z.sqlite",
      "soundbucket-2026-01-01.tar.zst",
    ]);
  });

  it("writes a snapshot and prunes to three", () => {
    const { sqlite, close } = openDatabase(join(dir, "a.db"));
    sqlite.exec("CREATE TABLE t (x)");
    let day = 1;
    for (; day <= 4; day++) {
      writeLocalSnapshot({
        sqlite,
        dataDir: dir,
        label: "pre-library-delete",
        now: () => new Date(Date.UTC(2026, 0, day)),
      });
    }
    close();
    expect(readdirSync(join(dir, "backups")).sort()).toEqual([
      "pre-library-delete-2026-01-02T00-00-00-000Z.sqlite",
      "pre-library-delete-2026-01-03T00-00-00-000Z.sqlite",
      "pre-library-delete-2026-01-04T00-00-00-000Z.sqlite",
    ]);
  });
});

describe("guardLibraryDelete", () => {
  const fakeLibs = (owner: string | null) => {
    const deleted: string[] = [];
    const libraries = {
      get: (id: string) => (id === "x" ? undefined : { id, ownerUserId: owner }),
      delete: (id: string) => {
        deleted.push(id);
        return true;
      },
    };
    // biome-ignore lint/suspicious/noExplicitAny: a minimal stand-in for the libraries service
    return { auth: { libraries } as any, deleted };
  };

  it("snapshots before an admin library goes", () => {
    const { auth, deleted } = fakeLibs(null);
    const snaps: string[] = [];
    guardLibraryDelete(auth, (label) => {
      snaps.push(label);
      expect(deleted).toEqual([]); // before the delete
      return "p";
    });
    expect(auth.libraries.delete("a")).toBe(true);
    expect(snaps).toEqual(["pre-library-delete"]);
    expect(deleted).toEqual(["a"]);
  });

  it("refuses the delete when the snapshot fails", () => {
    const { auth, deleted } = fakeLibs(null);
    guardLibraryDelete(auth, () => {
      throw new Error("disk full");
    });
    expect(() => auth.libraries.delete("a")).toThrow(/pre-delete snapshot failed: disk full/);
    expect(deleted).toEqual([]);
  });

  it("takes no snapshot for an owned library or a missing one", () => {
    const { auth, deleted } = fakeLibs("u1");
    let n = 0;
    guardLibraryDelete(auth, () => {
      n++;
      return "p";
    });
    auth.libraries.delete("a");
    auth.libraries.delete("x");
    expect(n).toBe(0);
    expect(deleted).toEqual(["a", "x"]);
  });
});
