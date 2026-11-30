import { describe, expect, it } from "vitest";
import { formatBackupName, parseBackupName } from "../../src/backup/names.js";

describe("backup names", () => {
  it("formats and parses round trip", () => {
    const d = new Date(Date.UTC(2026, 0, 2, 3, 4, 5, 6));
    const name = formatBackupName(d);
    expect(name).toBe("soundbucket-2026-01-02T03-04-05-006Z.sqlite.zst");
    expect(parseBackupName(name)?.getTime()).toBe(d.getTime());
  });

  it.each([
    "",
    "foo.txt",
    "soundbucket-2026-01-02T03-04-05-006Z.sqlite",
    "soundbucket-2026-01-02T03-04-05-006Z.sqlite.zst.json",
    "soundbucket-2026-01-02T03-04-05-006Z.sqlite.zst.part",
    "prefix/soundbucket-2026-01-02T03-04-05-006Z.sqlite.zst",
    "soundbucket-2026-13-02T03-04-05-006Z.sqlite.zst",
    "soundbucket-2026-02-31T03-04-05-006Z.sqlite.zst",
    "soundbucket-2026-01-02T25-04-05-006Z.sqlite.zst",
    "soundbucket-2026-01-02T03:04:05.006Z.sqlite.zst",
  ])("rejects %j", (n) => {
    expect(parseBackupName(n)).toBeNull();
  });
});
