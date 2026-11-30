import { existsSync } from "node:fs";
import type { Command } from "commander";
import { Registry } from "prom-client";
import { CliFailure, EXIT_FAILURE } from "./cli-errors.js";
import { type Config, loadConfig } from "./config.js";
import { openDatabase } from "./db/client.js";
import { migrate } from "./db/migrate.js";
import { createSilentLogger } from "./lib/logger.js";
import { createLidarrClient } from "./lidarr/client.js";
import { createLidarrMetrics } from "./lidarr/metrics.js";
import { LidarrService } from "./lidarr/service.js";

interface Io {
  env: NodeJS.ProcessEnv;
  out(s: string): void;
  err(s: string): void;
}

function open(config: Config) {
  if (!config.lidarr.enabled) {
    throw new CliFailure("Lidarr is not configured (SB_LIDARR_URL is unset)", EXIT_FAILURE);
  }
  const lc = config.lidarr;
  const haveDb = existsSync(config.dbPath);
  const opened = openDatabase(haveDb ? config.dbPath : ":memory:");
  if (!haveDb) migrate(opened.db);
  const metrics = { lidarr: createLidarrMetrics(new Registry()) };
  const service = new LidarrService({
    db: opened.db,
    config: lc,
    client: createLidarrClient({
      baseUrl: lc.url as string,
      apiKey: lc.apiKey as string,
      timeoutMs: lc.timeoutMs,
      qualityProfile: lc.qualityProfile,
      metadataProfile: lc.metadataProfile,
      rootFolderPath: lc.rootFolder as string,
      metrics: metrics.lidarr,
    }),
    // adminStatus() touches none of these.
    libraries: {} as never,
    scans: {} as never,
    audit: {} as never,
    logger: createSilentLogger(),
    metrics,
    now: Date.now,
  });
  return { service, opened, config };
}

/** What is wrong, in plain words (empty when everything checks out). */
export function lidarrProblems(
  st: Awaited<ReturnType<LidarrService["adminStatus"]>>,
  config: Config,
): string[] {
  const lc = config.lidarr;
  const out: string[] = [];
  if (!st.reachable) {
    if (st.error === "lidarr_auth") {
      out.push("Lidarr refused the API key. Copy it again from Lidarr, Settings, General.");
    } else if (st.error === "lidarr_bad_response") {
      out.push(
        "Lidarr answered, but not in the expected way. Check SB_LIDARR_URL (and its URL base) and that this is Lidarr v2 or newer.",
      );
    } else {
      out.push(
        `Cannot reach Lidarr at ${lc.url}. Check the address, that Lidarr is running, and (on Kubernetes) that the Tailscale egress proxy is up.`,
      );
    }
    return out;
  }
  if (!st.rootFolderOk) {
    out.push(
      `Lidarr has no usable root folder "${lc.rootFolder}". Add it in Lidarr (Settings, Media Management) or fix SB_LIDARR_ROOT_FOLDER so they match exactly.`,
    );
  }
  if (!st.qualityProfile.ok) {
    out.push(
      lc.qualityProfile
        ? `Lidarr has no quality profile named "${lc.qualityProfile}" (SB_LIDARR_QUALITY_PROFILE).`
        : "Lidarr has no quality profiles.",
    );
  }
  if (!st.metadataProfile.ok) {
    out.push(
      lc.metadataProfile
        ? `Lidarr has no metadata profile named "${lc.metadataProfile}" (SB_LIDARR_METADATA_PROFILE).`
        : "Lidarr has no metadata profiles.",
    );
  }
  return out;
}

export function registerLidarrCommands(program: Command, io: Io): void {
  const lidarr = program.command("lidarr").description("Lidarr album requests (phase 7)");

  lidarr
    .command("status")
    .description("same report as GET /api/admin/lidarr (never prints the API key)")
    .action(async () => {
      const { service, opened } = open(loadConfig(io.env));
      try {
        io.out(JSON.stringify(await service.adminStatus(), null, 2));
      } finally {
        opened.close();
      }
    });

  lidarr
    .command("test")
    .description("check the connection, root folder and profiles; explain what is wrong")
    .action(async () => {
      const config = loadConfig(io.env);
      const { service, opened } = open(config);
      try {
        const st = await service.adminStatus();
        io.out(
          `Lidarr ${config.lidarr.url}: ${st.reachable ? `reachable, version ${st.version ?? "unknown"}` : "NOT reachable"}`,
        );
        if (st.reachable) {
          io.out(`root folder ${config.lidarr.rootFolder}: ${st.rootFolderOk ? "ok" : "MISSING"}`);
          io.out(
            `quality profile ${st.qualityProfile.name ?? "(none)"}: ${st.qualityProfile.ok ? "ok" : "MISSING"}`,
          );
          io.out(
            `metadata profile ${st.metadataProfile.name ?? "(none)"}: ${st.metadataProfile.ok ? "ok" : "MISSING"}`,
          );
        }
        const problems = lidarrProblems(st, config);
        const libraryProblem = LidarrService.libraryProblem(
          opened.db,
          config.lidarr.libraryId as string,
        );
        if (libraryProblem && existsSync(config.dbPath)) problems.push(libraryProblem);
        if (!config.lidarr.webhookPassword) {
          io.out(
            "note: SB_LIDARR_WEBHOOK_PASSWORD is not set, so the webhook is off (scheduled scans only).",
          );
        } else if (!st.lastWebhook) {
          io.out(
            'note: no webhook seen yet. In Lidarr, Settings, Connect, use the webhook "Test" button.',
          );
        }
        if (problems.length > 0) {
          for (const p of problems) io.err(`problem: ${p}`);
          throw new CliFailure(
            `${problems.length} problem${problems.length === 1 ? "" : "s"} found`,
            EXIT_FAILURE,
          );
        }
        io.out("everything checks out");
      } finally {
        opened.close();
      }
    });
}
