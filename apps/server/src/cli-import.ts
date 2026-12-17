import { existsSync, writeFileSync } from "node:fs";
import type { Command } from "commander";
import { createAuthServices } from "./auth/services.js";
import { CliFailure, EXIT_CONFIG, EXIT_FAILURE } from "./cli-errors.js";
import type { UserCliIo } from "./cli-users.js";
import { loadConfig } from "./config.js";
import { openDatabase } from "./db/client.js";
import {
  AbsImportError,
  formatPodcastReport,
  formatReport,
  requireImportLibrary,
  runAbsImport,
  runAbsPodcastImport,
} from "./import/abs.js";

function parseMap(entries: string[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const e of entries) {
    const i = e.indexOf("=");
    if (i <= 0 || i === e.length - 1) {
      throw new CliFailure(
        `--user-map must look like abs_username=sb_username (got "${e}")`,
        EXIT_CONFIG,
      );
    }
    map.set(e.slice(0, i).trim(), e.slice(i + 1).trim());
  }
  return map;
}

/** `soundbucket import-abs`: DB-only (no bucket access, no process lock), safe next to a running server. */
export function registerImportCommand(program: Command, io: UserCliIo): void {
  program
    .command("import-abs")
    .description("import listening progress and bookmarks from an audiobookshelf v2.36.1 database")
    .requiredOption("--db <path>", "path to the audiobookshelf sqlite database (opened read-only)")
    .option("--library <name|id>", "the SoundBucket book library to import progress into")
    .option(
      "--podcast-library <name|id>",
      "the SoundBucket podcast library to import podcast subscriptions into (feeds only, no network)",
    )
    .option(
      "--user-map <abs=sb>",
      "map an audiobookshelf user to a SoundBucket user (repeatable)",
      (v: string, prev: string[] = []) => [...prev, v],
    )
    .option(
      "--prefix-strip <string>",
      "remove this prefix from audiobookshelf paths before matching",
    )
    .option(
      "--abs-library <name|id>",
      "audiobookshelf library to read (needed with several book libraries)",
    )
    .option("--apply", "write the changes (default is a dry run)", false)
    .option("--report <file>", "write the full report as JSON")
    .action(
      async (opts: {
        db: string;
        library?: string;
        podcastLibrary?: string;
        userMap?: string[];
        prefixStrip?: string;
        absLibrary?: string;
        apply: boolean;
        report?: string;
      }) => {
        if (!opts.library && !opts.podcastLibrary) {
          throw new CliFailure("--library or --podcast-library is required", EXIT_CONFIG);
        }
        const userMap = parseMap(opts.userMap ?? []);
        if (userMap.size === 0)
          throw new CliFailure("at least one --user-map is required", EXIT_CONFIG);
        const config = loadConfig(io.env);
        if (!existsSync(config.dbPath)) {
          throw new CliFailure(
            `database ${config.dbPath} does not exist; start the server once first`,
          );
        }
        const opened = openDatabase(config.dbPath);
        try {
          // Wrong library types are refused before anything is read or written.
          if (opts.library) requireImportLibrary(opened.db, opts.library, "book", "--library");
          if (opts.podcastLibrary) {
            requireImportLibrary(opened.db, opts.podcastLibrary, "podcast", "--podcast-library");
          }
          const svc = createAuthServices({ db: opened.db, config });
          const audit = (userId: string, counts: Record<string, number>) =>
            svc.audit.append({
              action: "import.abs",
              actorUserId: null,
              targetUserId: userId,
              details: { actor: "cli", ...counts },
            });
          const findUser = (name: string) => svc.users.findByUsername(name) ?? undefined;
          const reports: Record<string, unknown> = {};
          if (opts.library) {
            const report = runAbsImport({
              db: opened.db,
              absPath: opts.db,
              library: opts.library,
              userMap,
              prefixStrip: opts.prefixStrip,
              absLibrary: opts.absLibrary,
              apply: opts.apply,
              findUser,
              onApplied: audit,
            });
            for (const line of formatReport(report)) io.out(line);
            reports.books = report;
          }
          if (opts.podcastLibrary) {
            const report = runAbsPodcastImport({
              db: opened.db,
              absPath: opts.db,
              library: opts.podcastLibrary,
              userMap,
              apply: opts.apply,
              findUser,
              onApplied: audit,
            });
            for (const line of formatPodcastReport(report)) io.out(line);
            reports.podcasts = report;
          }
          if (opts.report) {
            // The book-only report keeps its phase 2 shape; podcasts add a second report.
            const body =
              opts.podcastLibrary && opts.library ? reports : (reports.books ?? reports.podcasts);
            writeFileSync(opts.report, `${JSON.stringify(body, null, 2)}\n`);
          }
        } catch (err) {
          if (err instanceof AbsImportError) {
            throw new CliFailure(err.message, err.kind === "schema" ? EXIT_CONFIG : EXIT_FAILURE);
          }
          throw err;
        } finally {
          opened.close();
        }
      },
    );
}
