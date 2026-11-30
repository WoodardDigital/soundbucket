import Database from "better-sqlite3";

export interface DatabaseCheck {
  ok: boolean;
  problems: string[];
  tableCounts: Record<string, number>;
  migrationCount: number;
}

/** Open read-only and run integrity_check + foreign_key_check. Never throws for a bad file. */
export function checkDatabaseFile(path: string): DatabaseCheck {
  const problems: string[] = [];
  const tableCounts: Record<string, number> = {};
  let migrationCount = 0;
  let sqlite: Database.Database | undefined;
  try {
    sqlite = new Database(path, { readonly: true, fileMustExist: true });
    const integrity = sqlite.pragma("integrity_check") as { integrity_check: string }[];
    if (integrity.length !== 1 || integrity[0]?.integrity_check !== "ok") {
      for (const r of integrity) problems.push(`integrity_check: ${r.integrity_check}`);
    }
    const fk = sqlite.pragma("foreign_key_check") as Record<string, unknown>[];
    for (const r of fk) problems.push(`foreign_key_check: ${JSON.stringify(r)}`);

    const tables = sqlite
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      )
      .all() as { name: string }[];
    for (const { name } of tables) {
      const row = sqlite
        .prepare(`SELECT count(*) AS n FROM "${name.replace(/"/g, '""')}"`)
        .get() as {
        n: number;
      };
      tableCounts[name] = row.n;
    }
    migrationCount = tableCounts.__drizzle_migrations ?? 0;
  } catch (err) {
    problems.push(`cannot read database: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    sqlite?.close();
  }
  return { ok: problems.length === 0, problems, tableCounts, migrationCount };
}

/** Tables whose rows are user data that a backup must not silently lose (phase 2). */
export const SANE_COUNT_TABLES = [
  "items",
  "progress",
  "bookmarks",
  "albums",
  "tracks",
  "playlists",
  "playlist_tracks",
  "podcasts",
  "episodes",
  "podcast_follows",
  "uploads",
  "upload_files",
  "uploaded_objects",
] as const;

/**
 * A snapshot that is empty in a table where the live database has rows is not a faithful backup.
 * Returns the problems found (empty when sane).
 */
export function checkSnapshotCounts(
  live: Database.Database,
  snapshotCounts: Record<string, number>,
): string[] {
  const problems: string[] = [];
  for (const t of SANE_COUNT_TABLES) {
    if (snapshotCounts[t] === undefined) continue; // a pre-phase-2 snapshot has no such table
    const row = live.prepare(`SELECT count(*) AS n FROM ${t}`).get() as { n: number };
    if (snapshotCounts[t] === 0 && row.n > 0) {
      problems.push(`snapshot has no rows in ${t} but the live database has ${row.n}`);
    }
  }
  return problems;
}
