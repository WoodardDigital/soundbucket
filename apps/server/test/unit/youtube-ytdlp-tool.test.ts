/**
 * The yt-dlp self-updater on the data volume (YOUTUBE-ADSKIP-SPEC 9.5a): the release is checked
 * against its published SHA-256 and a `--version` self-test before it replaces anything, the swap
 * never leaves the binary missing, and rollback swaps back. No network: the release host is a fake
 * `safeFetch`, and the "binaries" are tiny shell scripts that print a version.
 */
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import type { YoutubeSettings } from "../../src/config.js";
import type { SafeFetch, SafeFetchOptions } from "../../src/podcasts/safe-fetch.js";
import { createYtdlpTool, spawnRunner } from "../../src/youtube/ytdlp.js";

const script = (v: string) => `#!/bin/sh\necho ${v}\n`;
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const asset = process.arch === "arm64" ? "yt-dlp_linux_aarch64" : "yt-dlp_linux";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function setup(release: { body: string; sum: string }) {
  const root = mkdtempSync(join(tmpdir(), "sb-ytdlp-tool-"));
  dirs.push(root);
  const baked = join(root, "baked");
  writeFileSync(baked, script("2026.01.01"), { mode: 0o755 });
  const urls: string[] = [];
  const fetchRelease: SafeFetch = async (o: SafeFetchOptions) => {
    urls.push(o.url);
    const text = o.url.endsWith("/SHA2-256SUMS")
      ? `${"0".repeat(64)}  yt-dlp.exe\n${release.sum}  ${asset}\n`
      : release.body;
    return {
      status: 200,
      headers: {},
      body: Readable.from([Buffer.from(text)]),
      finalUrl: new URL(o.url),
      host: new URL(o.url).hostname,
      firstHop: null,
      redirects: 0,
      contentLength: null,
      destroy() {},
    };
  };
  const cfg = { bakedPath: baked, channel: "stable" } as unknown as YoutubeSettings;
  const tool = createYtdlpTool({
    cfg,
    dataDir: root,
    runner: spawnRunner,
    now: () => 1,
    fetchRelease,
    tmpDir: root,
  });
  const toolDir = join(root, "tools", "yt-dlp");
  return { tool, toolDir, urls };
}

describe("yt-dlp updater", () => {
  it("refuses a download that does not match its published SHA-256 and keeps the old binary", async () => {
    const body = script("2026.12.06");
    const { tool, toolDir } = setup({ body, sum: sha("something else") });
    await tool.ensure();
    expect(await tool.version()).toBe("2026.01.01");
    expect(await tool.update()).toBe("failed");
    expect(await tool.version()).toBe("2026.01.01");
    expect(readdirSync(toolDir).sort()).toEqual(["version.json", "yt-dlp"]);
  });

  it("refuses a release that fails its --version self-test", async () => {
    const body = "#!/bin/sh\nexit 3\n";
    const { tool } = setup({ body, sum: sha(body) });
    await tool.ensure();
    expect(await tool.update()).toBe("failed");
    expect(await tool.version()).toBe("2026.01.01");
  });

  it("swaps in a verified release from the release host, keeps the old one, and rolls back", async () => {
    const body = script("2026.12.06");
    const { tool, toolDir, urls } = setup({ body, sum: sha(body) });
    await tool.ensure();
    expect(await tool.update()).toBe("ok");
    expect(urls.every((u) => u.startsWith("https://github.com/yt-dlp/yt-dlp/releases/"))).toBe(
      true,
    );
    expect(await tool.version()).toBe("2026.12.06");
    expect(readFileSync(join(toolDir, "yt-dlp"), "utf8")).toBe(body);
    expect(readFileSync(join(toolDir, "yt-dlp.prev"), "utf8")).toBe(script("2026.01.01"));
    // No temporaries left behind.
    expect(readdirSync(toolDir).sort()).toEqual(["version.json", "yt-dlp", "yt-dlp.prev"]);
    expect(await tool.update()).toBe("unchanged");
    expect(await tool.rollback()).toBe("rolled_back");
    expect(readFileSync(join(toolDir, "yt-dlp"), "utf8")).toBe(script("2026.01.01"));
    expect(readFileSync(join(toolDir, "yt-dlp.prev"), "utf8")).toBe(body);
    expect(readdirSync(toolDir).sort()).toEqual(["version.json", "yt-dlp", "yt-dlp.prev"]);
    expect((await tool.info()).version).toBe("2026.01.01");
  });
});
