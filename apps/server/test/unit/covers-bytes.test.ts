import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PlaylistOrder } from "@soundbucket/api";
import { describe, expect, it, vi } from "vitest";
import { buildCover, isImageBytes } from "../../src/scan/covers.js";
import * as probe from "../../src/scan/probe.js";

const png = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(16),
]);
const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(16)]);
const webp = Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WEBPVP8 ")]);

describe("cover input sniffing", () => {
  it("accepts JPEG, PNG and WebP magic bytes only", () => {
    expect(isImageBytes(jpeg)).toBe(true);
    expect(isImageBytes(png)).toBe(true);
    expect(isImageBytes(webp)).toBe(true);
    expect(isImageBytes(Buffer.from("ffconcat version 1.0\nfile '/etc/passwd'\n"))).toBe(false);
    expect(isImageBytes(Buffer.from("#EXTM3U\nhttp://127.0.0.1/x\n"))).toBe(false);
    expect(isImageBytes(Buffer.alloc(3))).toBe(false);
  });

  it("never starts ffmpeg for non-image bytes, and pins format and protocols for images", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sb-cov-"));
    const run = vi.spyOn(probe, "runProcess").mockResolvedValue({
      code: 1,
      timedOut: false,
      stdout: "",
      stderr: "",
    } as never);
    try {
      const settings = { ffmpegPath: "ffmpeg", timeoutMs: 1000, artDir: dir, userAgent: "t" };
      const text = Buffer.from("ffconcat version 1.0\nfile '/etc/passwd'\n");
      expect(
        await buildCover(settings, { kind: "bytes", bytes: text, extension: ".jpg" }),
      ).toBeNull();
      expect(run).not.toHaveBeenCalled();

      await buildCover(settings, { kind: "bytes", bytes: png, extension: ".png" });
      const args = run.mock.calls[0]?.[0].args as string[];
      const i = args.indexOf("-i");
      expect(args.slice(i - 4, i)).toEqual(["-protocol_whitelist", "file", "-f", "image2"]);
    } finally {
      run.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("cover failures say why", () => {
  it("reports ffmpeg's reason (not silence) when it cannot decode the image", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sb-cov-"));
    const run = vi.spyOn(probe, "runProcess").mockResolvedValue({
      code: 1,
      timedOut: false,
      overflow: false,
      stdout: Buffer.alloc(0),
      stderr: "Decoder (codec webp) not found\n",
    } as never);
    const warnings: string[] = [];
    try {
      const settings = { ffmpegPath: "ffmpeg", timeoutMs: 1000, artDir: dir, userAgent: "t" };
      expect(
        await buildCover(
          settings,
          { kind: "bytes", bytes: webp, extension: ".webp", source: "feed" },
          (m) => warnings.push(m),
        ),
      ).toBeNull();
      expect(warnings).toEqual([
        "cover extraction failed: ffmpeg exited with 1: Decoder (codec webp) not found",
      ]);
    } finally {
      run.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("PlaylistOrder", () => {
  it("accepts as many ids as SB_PLAYLIST_MAX_TRACKS allows", () => {
    const ids = Array.from({ length: 100_000 }, (_, i) => `t${i}`);
    expect(PlaylistOrder.safeParse({ trackIds: ids }).success).toBe(true);
    expect(PlaylistOrder.safeParse({ trackIds: [...ids, "x"] }).success).toBe(false);
  });
});
