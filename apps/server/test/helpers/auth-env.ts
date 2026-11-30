import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAuthServices } from "../../src/auth/services.js";
import type { Config } from "../../src/config.js";
import { type OpenedDb, openDatabase } from "../../src/db/client.js";
import { migrate } from "../../src/db/migrate.js";

export const TEST_SECRET_KEY = "insecure-test-key-do-not-use-in-prod-0123456789";
export const DAY = 86_400_000;

export interface AuthEnv {
  opened: OpenedDb;
  svc: ReturnType<typeof createAuthServices>;
  /** The auth config the services were built with. */
  authConfig: Config["auth"];
  /** Mutable fake clock (epoch ms). */
  clock: { t: number };
  cleanup(): void;
}

/** Temp migrated database + auth services with a controllable clock. */
export function makeAuthEnv(
  auth: Partial<Config["auth"]> = {},
  secretKey = TEST_SECRET_KEY,
  mcp?: Config["mcp"],
): AuthEnv {
  const dir = mkdtempSync(join(tmpdir(), "sb-auth-"));
  const opened = openDatabase(join(dir, "t.db"));
  migrate(opened.db);
  const clock = { t: 1_800_000_000_000 };
  const authConfig: Config["auth"] = {
    requireTotp: "admins",
    sessionIdleDays: 30,
    sessionMaxDays: 90,
    inviteDefaultHours: 72,
    cookieSecure: false,
    auditRetentionDays: 180,
    ...auth,
  };
  const svc = createAuthServices({
    db: opened.db,
    now: () => clock.t,
    config: { secretKey, auth: authConfig, mcp },
  });
  return {
    opened,
    svc,
    authConfig,
    clock,
    cleanup() {
      opened.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
