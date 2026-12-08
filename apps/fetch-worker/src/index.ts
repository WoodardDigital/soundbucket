#!/usr/bin/env node
import { chmod, copyFile, mkdir, stat } from "node:fs/promises";
import { dirname } from "node:path";
import { ApiError, createClient } from "./api.js";
import { ConfigError, loadConfig } from "./config.js";
import { createLogger } from "./log.js";
import { createWorker } from "./worker.js";
import { spawnRunner } from "./ytdlp.js";

const log = createLogger();

/** Seed the updatable copy from the pinned one, and let yt-dlp update itself (it verifies its own download). */
async function prepareYtdlp(cfg: ReturnType<typeof loadConfig>): Promise<void> {
  if (cfg.ytdlpBakedPath) {
    const have = await stat(cfg.ytdlpPath).then(
      () => true,
      () => false,
    );
    if (!have) {
      await mkdir(dirname(cfg.ytdlpPath), { recursive: true });
      await copyFile(cfg.ytdlpBakedPath, cfg.ytdlpPath);
      await chmod(cfg.ytdlpPath, 0o755);
    }
  }
}

async function selfUpdate(cfg: ReturnType<typeof loadConfig>): Promise<void> {
  const r = await spawnRunner({
    bin: cfg.ytdlpPath,
    args: ["-U"],
    dir: cfg.stateDir,
    timeoutMs: 5 * 60_000,
    maxStdoutBytes: 64 * 1024,
  });
  log(r.code === 0 ? "info" : "warn", "yt-dlp update", { ok: r.code === 0 });
}

async function main(): Promise<void> {
  let cfg: ReturnType<typeof loadConfig>;
  try {
    cfg = loadConfig(process.env);
  } catch (e) {
    log("error", e instanceof ConfigError ? e.message : "invalid configuration");
    process.exit(2);
  }
  await mkdir(cfg.stateDir, { recursive: true });
  const client = createClient({ serverUrl: cfg.serverUrl, token: cfg.token });
  const worker = createWorker({ cfg, client, runner: spawnRunner, log });
  await worker.cleanStart();

  await prepareYtdlp(cfg);
  if (cfg.ytdlpUpdate !== "off") {
    await selfUpdate(cfg);
    if (cfg.ytdlpUpdate === "daily")
      setInterval(() => void selfUpdate(cfg), 24 * 3_600_000).unref();
  }
  const ver = await spawnRunner({
    bin: cfg.ytdlpPath,
    args: ["--version"],
    dir: cfg.stateDir,
    timeoutMs: 30_000,
    maxStdoutBytes: 1024,
  });
  const ytdlpVersion = ver.code === 0 ? ver.stdout.trim().slice(0, 40) : undefined;
  if (!ytdlpVersion)
    log("warn", "yt-dlp did not answer --version; jobs will fail until it is fixed");

  const ac = new AbortController();
  for (const s of ["SIGINT", "SIGTERM"] as const) process.on(s, () => ac.abort());
  try {
    const hello = await worker.hello(ytdlpVersion, ac.signal);
    log("info", "connected", {
      protocol: hello.protocol,
      enabled: hello.enabled,
      ytdlp: ytdlpVersion ?? null,
    });
    await worker.run(ac.signal);
  } catch (e) {
    if (e instanceof ApiError) {
      log("error", "the server refused this worker (revoked token or too old a worker)", {
        status: e.status,
        code: e.code,
      });
      process.exit(3);
    }
    if (!ac.signal.aborted) {
      log("error", "stopped", { error: (e as Error).name });
      process.exit(1);
    }
  }
}

void main();
