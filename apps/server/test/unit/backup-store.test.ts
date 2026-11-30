import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { formatBackupName } from "../../src/backup/names.js";
import { LocalBackupStore } from "../../src/backup/store.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sb-store-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("LocalBackupStore", () => {
  it("put/head/download/delete with sidecar metadata", async () => {
    const store = new LocalBackupStore(join(dir, "store"));
    const src = join(dir, "src.bin");
    writeFileSync(src, "hello");
    const name = formatBackupName(new Date(Date.UTC(2026, 0, 1)));
    await store.put(name, src, { sha256: "abc", "app-version": "1" });

    expect(await store.head(name)).toEqual({
      size: 5,
      metadata: { sha256: "abc", "app-version": "1" },
    });
    expect(
      JSON.parse(readFileSync(join(dir, "store", `${name}.json`), "utf8")).metadata.sha256,
    ).toBe("abc");
    expect(readdirSync(join(dir, "store")).some((f) => f.endsWith(".part"))).toBe(false);

    const dest = join(dir, "out", "x.bin");
    await store.download(name, dest);
    expect(readFileSync(dest, "utf8")).toBe("hello");

    await store.delete(name);
    expect(await store.head(name)).toBeNull();
    expect(existsSync(join(dir, "store", `${name}.json`))).toBe(false);
  });

  it("list returns only parsable names, newest first; missing dir is empty", async () => {
    const store = new LocalBackupStore(join(dir, "store"));
    expect(await store.list()).toEqual([]);
    const src = join(dir, "src.bin");
    writeFileSync(src, "x");
    const older = formatBackupName(new Date(Date.UTC(2026, 0, 1)));
    const newer = formatBackupName(new Date(Date.UTC(2026, 0, 2)));
    await store.put(older, src, {});
    await store.put(newer, src, {});
    writeFileSync(join(dir, "store", "random.txt"), "junk");
    writeFileSync(join(dir, "store", `${newer}.part`), "junk");
    const list = await store.list();
    expect(list.map((e) => e.name)).toEqual([newer, older]);
    expect(list[0]?.size).toBe(1);
  });

  it("head of a missing backup is null; missing sidecar yields empty metadata", async () => {
    const store = new LocalBackupStore(join(dir, "store"));
    expect(await store.head(formatBackupName(new Date()))).toBeNull();
    const name = formatBackupName(new Date(Date.UTC(2026, 0, 1)));
    const src = join(dir, "src.bin");
    writeFileSync(src, "x");
    await store.put(name, src, { a: "b" });
    rmSync(join(dir, "store", `${name}.json`));
    expect((await store.head(name))?.metadata).toEqual({});
  });
});
