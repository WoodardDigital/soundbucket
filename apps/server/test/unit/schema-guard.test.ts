import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openDatabase } from "../../src/db/client.js";
import { assertSchemaNotNewer, migrate, schemaAhead } from "../../src/db/migrate.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sb-schema-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("schema downgrade guard", () => {
  it("passes a fresh and a current database", () => {
    const { sqlite, db, close } = openDatabase(join(dir, "a.db"));
    expect(schemaAhead(sqlite)).toBeNull();
    migrate(db);
    expect(schemaAhead(sqlite)).toBeNull();
    expect(() =>
      assertSchemaNotNewer(sqlite, { allowDowngrade: false, warn: () => undefined }),
    ).not.toThrow();
    close();
  });

  it("refuses a database migrated by a newer build", () => {
    const { sqlite, db, close } = openDatabase(join(dir, "a.db"));
    migrate(db);
    const n = (
      sqlite.prepare("SELECT count(*) AS n FROM __drizzle_migrations").get() as { n: number }
    ).n;
    sqlite
      .prepare("INSERT INTO __drizzle_migrations (hash, created_at) VALUES ('future', ?)")
      .run(Date.now() + 365 * 86_400_000);
    expect(schemaAhead(sqlite)).toEqual({ applied: n + 1, known: n });
    expect(() =>
      assertSchemaNotNewer(sqlite, { allowDowngrade: false, warn: () => undefined }),
    ).toThrow(/schema is newer than this build/);
    const warned: string[] = [];
    assertSchemaNotNewer(sqlite, { allowDowngrade: true, warn: (m) => warned.push(m) });
    expect(warned[0]).toMatch(/SB_ALLOW_SCHEMA_DOWNGRADE=true/);
    close();
  });

  it("refuses when more migrations are recorded than the journal knows", () => {
    const { sqlite, db, close } = openDatabase(join(dir, "a.db"));
    migrate(db);
    sqlite.prepare("INSERT INTO __drizzle_migrations (hash, created_at) VALUES ('old', 1)").run();
    expect(schemaAhead(sqlite)).not.toBeNull();
    close();
  });
});
