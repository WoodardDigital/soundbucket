import { existsSync } from "node:fs";
import type { Command } from "commander";
import { eq, sql } from "drizzle-orm";
import { CliFailure } from "./cli-errors.js";
import { loadConfig } from "./config.js";
import { type Db, openDatabase } from "./db/client.js";
import { items, libraries } from "./db/schema.js";
import { listChurnHolds, releaseChurnHold } from "./podcasts/churn-hold.js";
import { cancelPurgeHolds, listPurgeHolds, releasePurgeHolds } from "./scan/purge-hold.js";

interface Io {
  env: NodeJS.ProcessEnv;
  out(s: string): void;
  err(s: string): void;
}

/** Open the existing database (works while the server runs; SQLite WAL allows it). */
function withDb<T>(io: Io, fn: (db: Db) => T): T {
  const config = loadConfig(io.env);
  if (!existsSync(config.dbPath)) throw new CliFailure(`Database ${config.dbPath} does not exist`);
  const opened = openDatabase(config.dbPath);
  try {
    return fn(opened.db);
  } finally {
    opened.close();
  }
}

function libraryId(db: Db, ref: string): string {
  const byId = db.select({ id: libraries.id }).from(libraries).where(eq(libraries.id, ref)).get();
  if (byId) return byId.id;
  const byName = db
    .select({ id: libraries.id })
    .from(libraries)
    .where(eq(libraries.name, ref))
    .all();
  if (byName.length === 1 && byName[0]) return byName[0].id;
  throw new CliFailure(`No single library with id or name "${ref}"`);
}

function podcastId(db: Db, ref: string): string {
  const byId = db
    .select({ id: items.id })
    .from(items)
    .where(sql`${items.id} = ${ref} AND ${items.kind} = 'podcast'`)
    .get();
  if (byId) return byId.id;
  const byTitle = db
    .select({ id: items.id })
    .from(items)
    .where(sql`${items.title} = ${ref} AND ${items.kind} = 'podcast'`)
    .all();
  if (byTitle.length === 1 && byTitle[0]) return byTitle[0].id;
  throw new CliFailure(`No single podcast with id or title "${ref}"`);
}

/** Admin commands for holds that need a human decision: large scan purges and podcast GUID churn. */
export function registerOpsCommands(program: Command, io: Io): void {
  const scan = program.command("scan").description("library scan holds");
  scan
    .command("holds")
    .description("list scans whose missing files are held back from purging")
    .action(() => {
      withDb(io, (db) => {
        const holds = listPurgeHolds(db);
        if (holds.length === 0) io.out("no purge holds");
        for (const h of holds) {
          io.out(
            `${h.libraryId}  ${h.count} files held (of ${h.libraryFiles}), marked missing ${new Date(h.markedAt).toISOString()}`,
          );
        }
      });
    });
  scan
    .command("release-hold <library>")
    .description("let the next scan purge the held files (library id or name)")
    .action((ref: string) => {
      withDb(io, (db) => {
        const n = releasePurgeHolds(db, libraryId(db, ref));
        io.out(`released ${n} files; the next scan purges them`);
      });
    });
  scan
    .command("cancel-hold <library>")
    .description("keep the held files: clear their missing flag (library id or name)")
    .action((ref: string) => {
      withDb(io, (db) => {
        const n = cancelPurgeHolds(db, libraryId(db, ref));
        io.out(`restored ${n} files; a later scan marks them again if the bucket still lacks them`);
      });
    });

  const pod = program.command("podcast").description("podcast feed holds");
  pod
    .command("held")
    .description("list feeds whose new episodes are held back after a GUID rewrite")
    .action(() => {
      withDb(io, (db) => {
        const holds = listChurnHolds(db);
        if (holds.length === 0) io.out("no held episodes");
        for (const h of holds) io.out(`${h.podcastItemId}  ${h.count} episodes held`);
      });
    });
  pod
    .command("release-held <podcast>")
    .description("queue a feed's held episodes for download (podcast id or exact title)")
    .option("--limit <n>", "queue only the newest n")
    .action((ref: string, opts: { limit?: string }) => {
      const limit = opts.limit === undefined ? undefined : Number(opts.limit);
      if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) {
        throw new CliFailure("--limit must be a positive integer");
      }
      withDb(io, (db) => {
        const n = releaseChurnHold(db, podcastId(db, ref), Date.now(), limit);
        io.out(`queued ${n} episodes for download`);
      });
    });
}
