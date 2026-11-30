import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { probeErrorText } from "../../src/scan/probe.js";
import { type DriveMediaEnv, makeDriveMediaEnv } from "../helpers/drive-media-env.js";
import { makeFixtures } from "../helpers/media-fixtures.js";

const spawns = vi.hoisted(() => [] as string[][]);
vi.mock("node:child_process", async (orig) => {
  const m = await orig<typeof import("node:child_process")>();
  return {
    ...m,
    spawn: (file: string, args: string[], o: object) => {
      spawns.push([file, ...args]);
      return m.spawn(file, args, o as never);
    },
  };
});

let e: DriveMediaEnv;
beforeEach(async () => {
  spawns.length = 0;
  e = await makeDriveMediaEnv({}); // the real ffprobe and ffmpeg
});
afterEach(async () => {
  await e.cleanup();
});

describe("the internal loopback probe proxy", () => {
  it("ffprobe and ffmpeg only ever see loopback proxy URLs, never Google or a token", async () => {
    const fx = makeFixtures(mkdtempSync(join(tmpdir(), "sb-drive-fx-")));
    const root = e.fake.addFolder("Audio");
    const a = e.fake.addFolder("Terry Pratchett", { parents: [root.id] });
    const b = e.fake.addFolder("The Colour of Magic", { parents: [a.id] });
    fx.parts.forEach((p, i) => {
      e.fake.addFile(`0${i + 1}.mp3`, p, { parents: [b.id] });
    });
    const u = await e.user("alice");
    const made = await e.library(u, root);
    expect(made.res.statusCode).toBe(201);
    await e.scans.idle();

    const probed = e.opened.db.all<{ s: string; n: number }>(
      sql`SELECT probe_status s, COUNT(*) n FROM files WHERE library_id = ${made.id} GROUP BY probe_status`,
    );
    expect(probed).toEqual([{ s: "ok", n: 3 }]);
    expect(e.opened.db.all<{ n: number }>(sql`SELECT COUNT(*) n FROM art`)[0]?.n).toBeGreaterThan(
      0,
    );

    const tools = spawns.filter(([f]) => /ffprobe|ffmpeg/.test(f as string));
    expect(tools.some(([f]) => /ffprobe/.test(f as string))).toBe(true);
    expect(tools.some(([f]) => /ffmpeg$/.test(f as string))).toBe(true); // the embedded cover
    const port = e.runtime.probe.boundPort;
    const urls = tools.flatMap((args) => {
      const i = args.indexOf("-i");
      const v = i >= 0 ? (args[i + 1] as string) : "";
      return /^https?:/.test(v) ? [v] : [];
    });
    expect(urls.length).toBeGreaterThanOrEqual(4);
    for (const url of urls) {
      expect(url).toMatch(new RegExp(`^http://127\\.0\\.0\\.1:${port}/p/[0-9a-f]{64}/file\\.mp3$`));
    }
    const everything = JSON.stringify(tools);
    expect(everything).not.toMatch(/googleapis|ya29|accounts\.google/);
    for (const secret of e.fake.issuedSecrets) expect(everything).not.toContain(secret);
    expect(everything).not.toContain(`:${e.fake.endpoints.loopbackPort}/`);
    // The fake Drive never saw ffprobe's user agent: only the server talked to it.
    expect(e.fake.requests.some((r) => r.userAgent === "SoundBucket/ffprobe-ua")).toBe(false);
    // Every token was released when its subprocess finished.
    expect(e.runtime.probe.activeTokens).toBe(0);
    expect(e.s3Calls).toEqual([]);
  }, 120_000);

  it("scrubs a probe URL token out of error text", () => {
    const tok = "a".repeat(64);
    const text = probeErrorText(
      `http://127.0.0.1:41234/p/${tok}/file.mp3: Server returned 404 Not Found`,
    );
    expect(text).not.toContain(tok);
    expect(text).toContain("/p/[redacted]/");
  });
});
