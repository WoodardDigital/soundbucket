import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createAuthServices } from "../../src/auth/services.js";
import { runCli } from "../../src/cli.js";
import { loadConfig } from "../../src/config.js";
import { openDatabase } from "../../src/db/client.js";
import { migrate } from "../../src/db/migrate.js";
import { driveCredentials, users } from "../../src/db/schema.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sb-drive-cli-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const env = () => ({
  SB_DATA_DIR: dir,
  SB_S3_ENDPOINT: "http://127.0.0.1:9",
  SB_S3_BUCKET: "media",
  SB_S3_ACCESS_KEY_ID: "a",
  SB_S3_SECRET_ACCESS_KEY: "b",
  SB_SECRET_KEY: "insecure-test-key-do-not-use-in-prod-0123456789",
  SB_PUBLIC_URL: "https://sb.example.test",
  SB_BACKUP_TARGET: "local",
});

async function cli(args: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(args, {
    out: (l) => out.push(l),
    err: (l) => err.push(l),
    env: env(),
  });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

/** A migrated database with one user and one connected credential whose secrets are recognisable. */
function seed() {
  const config = loadConfig(env());
  const opened = openDatabase(config.dbPath);
  migrate(opened.db);
  const auth = createAuthServices({ db: opened.db, config });
  const ben = auth.users.create({ username: "ben", passwordHash: "x" });
  const t = Date.now();
  opened.db
    .insert(driveCredentials)
    .values({
      id: "cred-1",
      userId: ben.id,
      mode: "byo",
      label: "mine",
      scopeLevel: "write",
      clientEnc: "v1:SENTINEL-CLIENT-CIPHERTEXT",
      refreshEnc: "v1:SENTINEL-REFRESH-CIPHERTEXT",
      accountEmail: "ben@example.test",
      status: "connected",
      createdAt: t,
      updatedAt: t,
    })
    .run();
  return { opened, ben };
}

describe("soundbucket drive / user drive-limit", () => {
  it("drive list shows status and never a secret", async () => {
    const { opened } = seed();
    opened.close();
    const r = await cli(["drive", "list"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("ben");
    expect(r.out).toContain("connected");
    expect(r.out).toContain("ben@example.test");
    expect(r.out).not.toContain("SENTINEL");
  });

  it("drive disconnect wipes the secret columns locally and audits it", async () => {
    const { opened } = seed();
    opened.close();
    const r = await cli(["drive", "disconnect", "ben"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("not revoked at Google");
    const again = openDatabase(loadConfig(env()).dbPath);
    const row = again.db
      .select()
      .from(driveCredentials)
      .where(eq(driveCredentials.id, "cred-1"))
      .get();
    expect(row).toMatchObject({ status: "revoked", clientEnc: null, refreshEnc: null });
    const audit = again.sqlite.prepare("SELECT action FROM audit_events").all() as {
      action: string;
    }[];
    expect(audit.map((a) => a.action)).toContain("drive.disconnect_admin");
    again.close();
    expect((await cli(["drive", "disconnect", "ben"])).code).not.toBe(0); // nothing left to disconnect
  });

  it("user drive-limit sets, resets and validates", async () => {
    const { opened, ben } = seed();
    opened.close();
    expect((await cli(["user", "drive-limit", "ben", "2"])).out).toContain("limited to 2");
    const limit = () => {
      const o = openDatabase(loadConfig(env()).dbPath);
      const v = o.db.select().from(users).where(eq(users.id, ben.id)).get()?.maxDriveLibraries;
      o.close();
      return v;
    };
    expect(limit()).toBe(2);
    expect((await cli(["user", "drive-limit", "ben", "default"])).out).toContain("server default");
    expect(limit()).toBeNull();
    expect((await cli(["user", "drive-limit", "ben", "99"])).code).not.toBe(0);
    expect((await cli(["user", "drive-limit", "nobody", "1"])).code).not.toBe(0);
  });
});
