import { existsSync } from "node:fs";
import { Command, CommanderError } from "commander";
import { runServe } from "./app.js";
import { restoreBackup } from "./backup/restore.js";
import { BackupService, NoBackupsError } from "./backup/service.js";
import { CliFailure, EXIT_CONFIG, EXIT_FAILURE, EXIT_OK } from "./cli-errors.js";
import { registerImportCommand } from "./cli-import.js";
import { registerLidarrCommands } from "./cli-lidarr.js";
import { registerOpsCommands } from "./cli-ops.js";
import { registerUserCommands, type UserCliIo } from "./cli-users.js";
import { type Config, ConfigError, loadConfig, redactConfig } from "./config.js";
import { openDatabase } from "./db/client.js";
import { migrate } from "./db/migrate.js";
import { acquireLock, LockHeldError, lockPath } from "./lib/lock.js";
import { createLogger } from "./lib/logger.js";
import { getVersion } from "./lib/version.js";
import { createMetrics } from "./metrics.js";
import { createStorage } from "./runtime.js";
import { analyzeCors, suggestedCorsConfig } from "./storage/cors.js";
import type { CorsState } from "./storage/s3.js";

export { EXIT_CONFIG, EXIT_FAILURE, EXIT_OK };

export interface CliIo extends UserCliIo {}

const fmtBytes = (n: number) => {
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let v = n;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
};

function backupContext(config: Config, opts: { requireDb: boolean }) {
  const logger = createLogger({ level: config.logLevel, stderr: true });
  const metrics = createMetrics({ version: getVersion(), dbPath: config.dbPath });
  const { backupStore } = createStorage(config, metrics);
  const haveDb = existsSync(config.dbPath);
  if (!haveDb && opts.requireDb) {
    throw new CliFailure(`Database ${config.dbPath} does not exist; nothing to back up`);
  }
  // Without a database (e.g. verifying remote backups on a fresh host) record into a throwaway one.
  const opened = openDatabase(haveDb ? config.dbPath : ":memory:");
  if (!haveDb) migrate(opened.db);
  const service = new BackupService({
    sqlite: opened.sqlite,
    store: backupStore,
    logger,
    metrics,
    now: () => new Date(),
    tmpDir: config.tmpDir,
    appVersion: getVersion(),
    retention: {
      recent: config.backup.keepRecent,
      weekly: config.backup.keepWeekly,
      monthly: config.backup.keepMonthly,
    },
  });
  return { service, store: backupStore, logger, close: () => opened.close() };
}

export function buildProgram(io: CliIo): Command {
  const program = new Command("soundbucket")
    .description("SoundBucket server")
    .exitOverride()
    .configureOutput({
      writeOut: (s) => io.out(s.trimEnd()),
      writeErr: (s) => io.err(s.trimEnd()),
    });

  const run = (fn: (config: Config) => Promise<void> | void) => async () => {
    const config = loadConfig(io.env);
    await fn(config);
  };

  program
    .command("serve", { isDefault: true })
    .description("run the server (default)")
    .action(async () => {
      await runServe({ env: io.env });
    });

  program
    .command("config")
    .description("configuration utilities")
    .command("check")
    .description("validate the environment and print the redacted configuration")
    .action(
      run((config) => {
        io.out(JSON.stringify(redactConfig(config), null, 2));
        for (const w of config.warnings) io.err(`warning: ${w}`);
      }),
    );

  program
    .command("storage")
    .description("storage utilities")
    .command("check")
    .description("read-only report on the media bucket (never writes)")
    .option("--prefix <prefix>", "count objects under this prefix", "")
    .option("--max-objects <n>", "stop counting after this many objects", "10000")
    .action(async (opts: { prefix: string; maxObjects: string }) => {
      const max = Number(opts.maxObjects);
      if (!Number.isInteger(max) || max < 1) {
        throw new CliFailure("--max-objects must be a positive integer", EXIT_CONFIG);
      }
      const config = loadConfig(io.env);
      const { media } = createStorage(config, undefined, { forceReadOnlyMedia: true });
      try {
        await media.headBucket();
      } catch (err) {
        throw new CliFailure(`HeadBucket ${config.s3.bucket} failed: ${(err as Error).message}`);
      }
      io.out(`bucket ${config.s3.bucket} at ${config.s3.endpoint}: reachable`);
      const prefixes = await media.listPrefixes("");
      io.out(`top-level prefixes (${prefixes.length}):`);
      for (const p of prefixes) io.out(`  ${p}`);
      let count = 0;
      let size = 0;
      let capped = false;
      for await (const o of media.list(opts.prefix)) {
        if (count >= max) {
          capped = true;
          break;
        }
        count++;
        size += o.size;
      }
      io.out(
        `objects under "${opts.prefix}": ${capped ? "at least " : ""}${count}, ${fmtBytes(size)}${capped ? ` (stopped at --max-objects ${max})` : ""}`,
      );
      // CORS is informational only: it never affects the exit code.
      let cors: CorsState | undefined;
      try {
        cors = await media.getCors();
      } catch (err) {
        io.out(`CORS: could not read configuration (${(err as Error).message}); ignoring`);
      }
      if (cors?.status === "unsupported") {
        io.out(
          "CORS: this endpoint does not support CORS policies (common on S3-compatible providers). SoundBucket does not require bucket CORS.",
        );
      } else if (cors) {
        const analysis = analyzeCors(cors.status === "rules" ? cors.rules : null, config.publicUrl);
        io.out(
          `CORS (informational; not required by SoundBucket): playback=${analysis.playback} download=${analysis.download} upload=${analysis.upload}`,
        );
        for (const p of analysis.problems) io.out(`  - ${p}`);
        if (!analysis.download || !analysis.upload) {
          io.out(
            "Optional CORS configuration for providers that support it (apply it yourself; SoundBucket never writes CORS):",
          );
          io.out(
            JSON.stringify(
              suggestedCorsConfig(config.publicUrl ?? "https://soundbucket.example.com"),
              null,
              2,
            ),
          );
        }
      }
    });

  const backup = program.command("backup").description("database backups");
  backup
    .command("create")
    .description("create a backup now")
    .action(async () => {
      const ctx = backupContext(loadConfig(io.env), { requireDb: true });
      try {
        const r = await ctx.service.create("manual");
        io.out(`created ${r.name} (${fmtBytes(r.sizeBytes)}) in ${ctx.store.description}`);
      } finally {
        ctx.close();
      }
    });
  backup
    .command("list")
    .description("list backups, newest first")
    .action(async () => {
      const config = loadConfig(io.env);
      const { backupStore } = createStorage(config);
      const entries = await backupStore.list();
      io.out(`${backupStore.description}: ${entries.length} backup(s)`);
      for (const e of entries) io.out(`${e.name}  ${fmtBytes(e.size)}  ${e.date.toISOString()}`);
    });
  backup
    .command("verify [name]")
    .description("download and verify a backup (default: newest)")
    .action(async (name?: string) => {
      const ctx = backupContext(loadConfig(io.env), { requireDb: false });
      try {
        const r = await ctx.service.verify(name);
        if (!r.ok) throw new CliFailure(`verification of ${r.name} FAILED: ${r.error}`);
        io.out(`${r.name}: OK`);
      } finally {
        ctx.close();
      }
    });
  backup
    .command("prune")
    .description("delete backups outside the retention policy")
    .action(async () => {
      const ctx = backupContext(loadConfig(io.env), { requireDb: false });
      try {
        const r = await ctx.service.prune();
        io.out(`kept ${r.kept.length}, deleted ${r.deleted.length}`);
        for (const d of r.deleted) io.out(`  deleted ${d}`);
      } finally {
        ctx.close();
      }
    });

  program
    .command("restore")
    .description("restore the database from a backup (server must be stopped)")
    .option("--name <name>", "backup to restore (default: newest valid)")
    .option("--force", "replace an existing database (it is moved aside, not deleted)", false)
    .action(async (opts: { name?: string; force: boolean }) => {
      const config = loadConfig(io.env);
      // Hold the lock for the whole restore so `serve` cannot start (or be running) meanwhile.
      let lock: ReturnType<typeof acquireLock>;
      try {
        lock = acquireLock(lockPath(config.dataDir));
      } catch (err) {
        if (!(err instanceof LockHeldError)) throw err;
        throw new CliFailure(`SoundBucket is running (pid ${err.pid}); stop it before restoring`);
      }
      const { backupStore } = createStorage(config);
      let res: Awaited<ReturnType<typeof restoreBackup>>;
      try {
        res = await restoreBackup({
          store: backupStore,
          name: opts.name,
          dbPath: config.dbPath,
          tmpDir: config.tmpDir,
          force: opts.force,
          logger: createLogger({ level: config.logLevel, stderr: true }),
        });
      } finally {
        lock.release();
      }
      io.out(`restored ${res.name} into ${config.dbPath}`);
      for (const m of res.movedAside) io.out(`  previous database moved to ${m}`);
    });

  registerUserCommands(program, io);
  registerImportCommand(program, io);
  registerLidarrCommands(program, io);
  registerOpsCommands(program, io);

  return program;
}

/** Run the CLI and return the process exit code (never throws). */
export async function runCli(argv: string[], io: CliIo): Promise<number> {
  const program = buildProgram(io);
  try {
    await program.parseAsync(argv, { from: "user" });
    return EXIT_OK;
  } catch (err) {
    if (err instanceof CommanderError) {
      return err.exitCode === 0 ? EXIT_OK : EXIT_CONFIG;
    }
    if (err instanceof ConfigError) {
      io.err(err.message);
      return EXIT_CONFIG;
    }
    if (err instanceof CliFailure) {
      io.err(`error: ${err.message}`);
      return err.code;
    }
    if (err instanceof NoBackupsError) {
      io.err(`error: ${err.message}`);
      return EXIT_FAILURE;
    }
    io.err(`error: ${err instanceof Error ? err.message : String(err)}`);
    return EXIT_FAILURE;
  }
}
