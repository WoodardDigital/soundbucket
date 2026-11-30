import { describe, expect, it } from "vitest";
import { ApiError } from "../api/client";
import { rejectMessage, uploadCodeMessage } from "../api/messages";
import { chunkCount, chunkRange, missingParts } from "./chunker";
import {
  compactBytes,
  MAX_QUOTA_BYTES,
  parseSize,
  quotaSummary,
  toField,
  usageLine,
} from "./format";
import { matchFiles } from "./resume";
import { acceptFor, validateFiles } from "./validate";

const MB = 1024 * 1024;

describe("chunker", () => {
  it("counts parts around the boundaries", () => {
    expect(chunkCount(1, 50 * MB)).toBe(1);
    expect(chunkCount(50 * MB, 50 * MB)).toBe(1);
    expect(chunkCount(50 * MB + 1, 50 * MB)).toBe(2);
    expect(chunkCount(100 * MB, 50 * MB)).toBe(2);
    expect(chunkCount(0, 50 * MB)).toBe(0);
  });

  it("gives offsets and a short last part", () => {
    const size = 120 * MB + 7;
    expect(chunkRange(size, 50 * MB, 1)).toEqual({ n: 1, start: 0, end: 50 * MB, length: 50 * MB });
    expect(chunkRange(size, 50 * MB, 3)).toEqual({
      n: 3,
      start: 100 * MB,
      end: size,
      length: 20 * MB + 7,
    });
  });

  it("handles an exact multiple and a one byte file", () => {
    expect(chunkRange(100 * MB, 50 * MB, 2).length).toBe(50 * MB);
    expect(chunkRange(1, 50 * MB, 1)).toEqual({ n: 1, start: 0, end: 1, length: 1 });
  });

  it("rejects part numbers out of range", () => {
    expect(() => chunkRange(10, 5, 0)).toThrow(RangeError);
    expect(() => chunkRange(10, 5, 3)).toThrow(RangeError);
  });

  it("lists the missing parts", () => {
    expect(missingParts(5, [1, 2, 4])).toEqual([3, 5]);
    expect(missingParts(3)).toEqual([1, 2, 3]);
    expect(missingParts(2, [1, 2])).toEqual([]);
  });
});

describe("byte units", () => {
  it("parses a number plus unit to whole bytes", () => {
    expect(parseSize("10", "GB")).toBe(10_000_000_000);
    expect(parseSize("1.5", "GB")).toBe(1_500_000_000);
    expect(parseSize("250", "MB")).toBe(250_000_000);
    expect(parseSize("0", "GB")).toBe(0);
    expect(parseSize(" 2,5 ", "GB")).toBe(2_500_000_000);
  });

  it("rounds sub-byte fractions", () => {
    expect(parseSize("0.0000000004", "GB")).toBe(0);
    expect(parseSize("0.0000000006", "GB")).toBe(1);
  });

  it("refuses junk, negatives and huge values", () => {
    for (const bad of ["", "abc", "-1", "1e3", "1.2.3", "10 GB"]) {
      expect(parseSize(bad, "GB")).toBeNull();
    }
    expect(parseSize(String(MAX_QUOTA_BYTES / 1e9 + 1), "GB")).toBeNull();
    expect(parseSize("99999999999999999999", "GB")).toBeNull();
    expect(parseSize(String(MAX_QUOTA_BYTES / 1e9), "GB")).toBe(MAX_QUOTA_BYTES);
  });

  it("formats", () => {
    expect(compactBytes(10_000_000_000)).toBe("10 GB");
    expect(compactBytes(3_200_000_000)).toBe("3.2 GB");
    expect(compactBytes(640_000_000)).toBe("640 MB");
    expect(usageLine(3_200_000_000, 10_000_000_000)).toBe("3.2 GB of 10 GB used");
    expect(usageLine(3_200_000_000, null)).toBe("3.2 GB used");
    expect(toField(10_000_000_000)).toEqual({ value: "10", unit: "GB" });
    expect(toField(250_000_000)).toEqual({ value: "250", unit: "MB" });
    expect(toField(0)).toEqual({ value: "0", unit: "GB" });
  });

  it("builds the summary line exactly", () => {
    expect(
      quotaSummary({
        ownedLibraries: 1,
        maxLibraries: 2,
        usedBytes: 3_200_000_000,
        maxStorageBytes: 10_000_000_000,
      }),
    ).toBe("1 of 2 libraries · 3.2 GB of 10 GB used");
  });
});

describe("validate", () => {
  const limits = { maxFileBytes: 4_000_000_000, maxFiles: 3, allowanceBytes: null };
  const f = (name: string, size = 1000) => ({ name, size });

  it("accepts the per-kind audio types and covers", () => {
    expect(validateFiles("book", [f("a.m4b"), f("cover.jpg")], limits).ok).toBe(true);
    expect(validateFiles("music", [f("a.wav"), f("b.FLAC")], limits).ok).toBe(true);
  });

  it("applies the per-kind extension lists", () => {
    expect(validateFiles("music", [f("a.m4b")], limits).perFile[0]).toMatch(/Not a music file/);
    expect(validateFiles("book", [f("a.wav")], limits).perFile[0]).toMatch(/Not an audiobook/);
    expect(validateFiles("book", [f("notes.txt")], limits).ok).toBe(false);
    expect(validateFiles("book", [f("noext")], limits).ok).toBe(false);
  });

  it("checks sizes", () => {
    const v = validateFiles("book", [f("a.m4b", 5_000_000_000)], limits);
    expect(v.perFile[0]).toBe("Too large: limit is 4 GB");
    expect(validateFiles("book", [f("cover.png", 11 * MB)], limits).perFile[0]).toMatch(
      /Too large/,
    );
    expect(validateFiles("book", [f("a.m4b", 0)], limits).ok).toBe(false);
  });

  it("allows one cover only", () => {
    const v = validateFiles("book", [f("a.m4b"), f("cover.jpg"), f("back.png")], limits);
    expect(v.perFile).toEqual([null, null, "Only one cover image per upload"]);
  });

  it("limits the file count", () => {
    const v = validateFiles("music", [f("1.mp3"), f("2.mp3"), f("3.mp3"), f("4.mp3")], limits);
    expect(v.general).toMatch(/limit is 3/);
    expect(v.ok).toBe(false);
  });

  it("checks the total against the remaining allowance", () => {
    const tight = { ...limits, allowanceBytes: 1500 };
    expect(validateFiles("music", [f("1.mp3"), f("2.mp3")], tight).general).toMatch(
      /Not enough storage allowance/,
    );
    expect(validateFiles("music", [f("1.mp3")], tight).ok).toBe(true);
    expect(validateFiles("music", [f("1.mp3")], { ...limits, allowanceBytes: 0 }).ok).toBe(false);
  });

  it("an empty choice is not ok and accept lists both", () => {
    expect(validateFiles("book", [], limits).ok).toBe(false);
    expect(acceptFor("book")).toContain(".m4b");
    expect(acceptFor("book")).toContain(".webp");
    expect(acceptFor("music")).not.toContain(".m4b");
  });
});

describe("resume matching", () => {
  const file = (name: string, size: number) => ({ name, size }) as File;
  const sf = (id: string, name: string, size: number, status = "pending") =>
    ({ id, name, size, status }) as never;

  it("matches by name and size", () => {
    const s = { files: [sf("1", "a.mp3", 10), sf("2", "b.mp3", 20)] };
    const m = matchFiles(s, [file("b.mp3", 20), file("a.mp3", 10)]);
    expect([...m.matched.keys()]).toEqual(["1", "2"]);
    expect(m.unmatched).toEqual([]);
    expect(m.missing).toEqual([]);
  });

  it("same name with a different size does not match", () => {
    const s = { files: [sf("1", "a.mp3", 10)] };
    const m = matchFiles(s, [file("a.mp3", 11)]);
    expect(m.matched.size).toBe(0);
    expect(m.unmatched).toHaveLength(1);
    expect(m.missing).toHaveLength(1);
  });

  it("uses each chosen file once for duplicate names", () => {
    const s = { files: [sf("1", "a.mp3", 10), sf("2", "a.mp3", 10)] };
    const m = matchFiles(s, [file("a.mp3", 10)]);
    expect([...m.matched.keys()]).toEqual(["1"]);
    expect(m.missing.map((x) => x.id)).toEqual(["2"]);
  });

  it("ignores extra files and files that need no bytes", () => {
    const s = { files: [sf("1", "a.mp3", 10), sf("2", "done.mp3", 5, "committed")] };
    const m = matchFiles(s, [file("a.mp3", 10), file("done.mp3", 5), file("extra.mp3", 1)]);
    expect([...m.matched.keys()]).toEqual(["1"]);
    expect(m.unmatched.map((x) => x.name)).toEqual(["done.mp3", "extra.mp3"]);
  });
});

describe("messages", () => {
  it("maps every reject code to a sentence, never a raw code", () => {
    const codes = [
      "unsupported_type",
      "not_audio",
      "not_image",
      "unplayable_codec",
      "probe_failed",
      "size_mismatch",
      "incomplete",
      "destination_exists",
      "duplicate_cover",
      "ambiguous_cover",
      "quota_exceeded",
      "upload_forbidden",
      "storage_error",
    ];
    for (const c of codes) {
      const text = rejectMessage(c);
      expect(text).not.toContain("_");
      expect(text.length).toBeGreaterThan(10);
    }
    expect(rejectMessage("unplayable_codec")).toBe(
      "This audio format can't be played in a browser",
    );
    expect(rejectMessage("destination_exists")).toBe(
      "A file with this name is already in that folder",
    );
    expect(rejectMessage("quota_exceeded")).toBe("Not enough storage allowance");
    expect(rejectMessage(null)).toBe("This file couldn't be added");
  });

  it("maps every phase 5 error code to a sentence", () => {
    const codes = [
      "storage_read_only",
      "uploads_disabled",
      "user_libraries_disabled",
      "library_limit",
      "upload_limit",
      "upload_forbidden",
      "quota_exceeded",
      "part_too_large",
      "bad_part_size",
      "unsupported_type",
      "too_many_parts",
      "too_many_files",
      "file_too_large",
      "upload_stalled",
      "too_many_uploads",
      "part_corrupt",
      "storage_error",
      "unsupported_library_kind",
      "invalid_name",
      "name_taken",
    ];
    for (const code of codes) {
      const text = uploadCodeMessage(new ApiError({ kind: "http", status: 400, code }));
      expect(text, code).toBeTruthy();
      expect(text).not.toContain("_");
    }
  });

  it("puts the caller's numbers in the quota sentence", () => {
    const err = new ApiError({ kind: "http", status: 413, code: "quota_exceeded" });
    err.details = {
      maxBytes: 10_000_000_000,
      usedBytes: 8_000_000_000,
      reservedBytes: 1_000_000_000,
      requestedBytes: 3_000_000_000,
    };
    expect(uploadCodeMessage(err)).toBe(
      "Not enough storage allowance. You have 1 GB free; these files need 3 GB.",
    );
  });
});
