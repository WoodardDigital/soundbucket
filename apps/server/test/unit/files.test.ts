import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  compressFile,
  decompressFile,
  fileTimestamp,
  removeQuietly,
  sha256File,
} from "../../src/lib/files.js";
import { getVersion } from "../../src/lib/version.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sb-files-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("files", () => {
  it("sha256File matches crypto", async () => {
    const p = join(dir, "a");
    writeFileSync(p, "hello");
    expect(await sha256File(p)).toBe(createHash("sha256").update("hello").digest("hex"));
  });

  it("compress/decompress round trip", async () => {
    const src = join(dir, "src");
    const data = Buffer.concat([randomBytes(5000), Buffer.alloc(200_000, 7)]);
    writeFileSync(src, data);
    await compressFile(src, join(dir, "c.zst"));
    await decompressFile(join(dir, "c.zst"), join(dir, "out"));
    expect(readFileSync(join(dir, "out")).equals(data)).toBe(true);
    expect(readFileSync(join(dir, "c.zst")).length).toBeLessThan(data.length);
    expect(await sha256File(join(dir, "out"))).toBe(await sha256File(src));
  });

  it("decompress rejects garbage", async () => {
    writeFileSync(join(dir, "g.zst"), randomBytes(1000));
    await expect(decompressFile(join(dir, "g.zst"), join(dir, "o"))).rejects.toThrow();
  });

  it("fileTimestamp is filesystem-safe", () => {
    expect(fileTimestamp(new Date("2026-01-02T03:04:05.678Z"))).toBe("2026-01-02T03-04-05-678Z");
  });

  it("removeQuietly ignores missing files", async () => {
    const p = join(dir, "x");
    writeFileSync(p, "1");
    await removeQuietly(p, join(dir, "nope"));
    expect(existsSync(p)).toBe(false);
  });

  it("getVersion reads package.json and honours SB_VERSION", () => {
    expect(getVersion({})).toMatch(/^\d+\.\d+\.\d+/);
    expect(getVersion({ SB_VERSION: "abc123" })).toBe("abc123");
  });
});
