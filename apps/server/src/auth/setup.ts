import { eq } from "drizzle-orm";
import { type Db, immediate, type Tx } from "../db/client.js";
import { appSettings, type User, users } from "../db/schema.js";
import type { Clock } from "./clock.js";
import { hashToken, randomToken, safeEqual } from "./crypto.js";
import { AuthError } from "./errors.js";
import { insertUser } from "./users.js";

const TOKEN_KEY = "setup_token_hash";
const DONE_KEY = "setup_completed_at";

type Handle = Db | Tx;

function getSetting(d: Handle, key: string): string | undefined {
  return d.select().from(appSettings).where(eq(appSettings.key, key)).get()?.value;
}
function putSetting(d: Handle, key: string, value: string): void {
  d.insert(appSettings)
    .values({ key, value })
    .onConflictDoUpdate({ target: appSettings.key, set: { value } })
    .run();
}

export function createSetup({ db, now }: { db: Db; now: Clock }) {
  const userCount = (d: Handle) => d.select({ id: users.id }).from(users).limit(1).all().length;

  return {
    /** True while no user exists. */
    isNeeded(): boolean {
      return userCount(db) === 0;
    },

    completedAt(): number | null {
      const v = getSetting(db, DONE_KEY);
      return v ? Number(v) : null;
    },

    /** Idempotent; also called when users are created outside the setup flow (CLI). */
    markCompleted(): void {
      immediate(db, (tx) => {
        if (!getSetting(tx, DONE_KEY)) putSetting(tx, DONE_KEY, String(now()));
        tx.delete(appSettings).where(eq(appSettings.key, TOKEN_KEY)).run();
      });
    },

    /**
     * Make a new setup token (replacing any earlier one) and store its hash. Returns the
     * plaintext once, or null if setup is already done (a user exists).
     */
    issueToken(): string | null {
      return immediate(db, (tx) => {
        if (userCount(tx) > 0) {
          if (!getSetting(tx, DONE_KEY)) putSetting(tx, DONE_KEY, String(now()));
          tx.delete(appSettings).where(eq(appSettings.key, TOKEN_KEY)).run();
          return null;
        }
        const token = randomToken(24);
        putSetting(tx, TOKEN_KEY, hashToken(token));
        return token;
      });
    },

    /** Constant-time check, without consuming. */
    verifyToken(token: string): boolean {
      const stored = getSetting(db, TOKEN_KEY);
      // Compare even when nothing is stored, so the failure path costs the same.
      const ok = safeEqual(hashToken(token), stored ?? "");
      return ok && stored !== undefined;
    },

    /**
     * Create the first admin. Atomic: refuses once any user exists (`setup_complete`), checks
     * the token in constant time (`invalid_setup_token`), then consumes it. Hash the password
     * BEFORE calling.
     */
    complete(input: {
      token: string;
      username: string;
      passwordHash: string;
      displayName?: string | null;
    }): User {
      return immediate(db, (tx) => {
        if (userCount(tx) > 0) throw new AuthError("setup_complete", "setup is already complete");
        const stored = getSetting(tx, TOKEN_KEY);
        const match = safeEqual(hashToken(input.token), stored ?? "");
        if (!match || stored === undefined) {
          throw new AuthError("invalid_setup_token", "invalid setup token");
        }
        const t = now();
        const user = insertUser(tx, t, {
          username: input.username,
          passwordHash: input.passwordHash,
          displayName: input.displayName,
          isAdmin: true,
        });
        tx.delete(appSettings).where(eq(appSettings.key, TOKEN_KEY)).run();
        putSetting(tx, DONE_KEY, String(t));
        return user;
      });
    },
  };
}

export type SetupService = ReturnType<typeof createSetup>;
