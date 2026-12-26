import { existsSync, rmSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import type { Command } from "commander";
import { eq, sql } from "drizzle-orm";
import { AuthError } from "./auth/errors.js";
import { hashPassword, validatePassword } from "./auth/password.js";
import { type AuthServices, createAuthServices } from "./auth/services.js";
import { normalizeUsername, validateUsername } from "./auth/users.js";
import { CliFailure } from "./cli-errors.js";
import { type Config, loadConfig } from "./config.js";
import { openDatabase } from "./db/client.js";
import { type User, users } from "./db/schema.js";
import { createDrive } from "./drive/index.js";
import { createSilentLogger } from "./lib/logger.js";
import { createMetrics } from "./metrics.js";
import { createStorage } from "./runtime.js";
import { formatBytes } from "./uploads/index.js";
import { reconcileLedger } from "./uploads/janitor.js";
import { ownedLibraries, usedBytes } from "./uploads/quota.js";

export interface UserCliIo {
  out: (line: string) => void;
  err: (line: string) => void;
  env: NodeJS.ProcessEnv;
  /** Whole stdin as text, for `--password-stdin`. */
  readStdin?: () => Promise<string>;
  /** Prompt without echo; only offered when stdin is a terminal. */
  promptSecret?: (question: string) => Promise<string>;
}

interface Ctx {
  config: Config;
  svc: AuthServices;
  db: ReturnType<typeof openDatabase>["db"];
  close(): void;
}

/** `10GB`, `500 MB`, `1.5TiB` or a plain byte count; binary units (1 GB = 1024^3). */
export function parseSize(raw: string): number {
  const m = /^\s*(\d+(?:\.\d+)?)\s*([kmgtp]?)i?b?\s*$/i.exec(raw);
  if (!m) throw new CliFailure(`cannot read "${raw}" as a size (try 10GB, 500MB or a byte count)`);
  const unit = (m[2] ?? "").toLowerCase();
  const n = Math.round(Number(m[1]) * 1024 ** ("kmgtp".indexOf(unit) + 1));
  if (!Number.isSafeInteger(n) || n > 2 ** 50)
    throw new CliFailure("storage must be at most 2^50 bytes");
  return n;
}

/**
 * Open the existing database for a user command. No process lock: SQLite WAL + busy_timeout let
 * this run next to the server. The database must already exist and be migrated (the server does
 * both at startup); creating it here would also defeat SB_AUTO_RESTORE on a fresh host.
 */
function open(io: UserCliIo): Ctx {
  const config = loadConfig(io.env);
  if (!existsSync(config.dbPath)) {
    throw new CliFailure(
      `database ${config.dbPath} does not exist; start the server once first (it creates and migrates it)`,
    );
  }
  const opened = openDatabase(config.dbPath);
  const hasUsers = opened.sqlite
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'users'")
    .get();
  if (!hasUsers) {
    opened.close();
    throw new CliFailure("database has no users table yet; start the server once to migrate it");
  }
  return {
    config,
    svc: createAuthServices({ db: opened.db, config }),
    db: opened.db,
    close: () => opened.close(),
  };
}

async function withCtx<T>(io: UserCliIo, fn: (c: Ctx) => Promise<T> | T): Promise<T> {
  const ctx = open(io);
  try {
    return await fn(ctx);
  } catch (err) {
    if (err instanceof AuthError) throw new CliFailure(err.message);
    throw err;
  } finally {
    ctx.close();
  }
}

function osUser(): string {
  try {
    return userInfo().username;
  } catch {
    return "unknown";
  }
}

/** CLI actions have no signed-in actor: null actor, `actor: "cli"` in the details. */
const cliAudit = (
  c: Ctx,
  action: Parameters<AuthServices["audit"]["append"]>[0]["action"],
  target: User,
  details: Record<string, unknown> = {},
) =>
  c.svc.audit.append({
    action,
    actorUserId: null,
    targetUserId: target.id,
    details: { actor: "cli", osUser: osUser(), ...details },
  });

function mustUser(c: Ctx, username: string): User {
  const u = c.svc.users.findByUsername(username);
  if (!u) throw new CliFailure(`no such user: ${normalizeUsername(username)}`);
  return u;
}

async function readPassword(io: UserCliIo, fromStdin: boolean): Promise<string> {
  if (fromStdin) {
    if (!io.readStdin) throw new CliFailure("--password-stdin is not available here");
    return (await io.readStdin()).replace(/\r?\n$/, "");
  }
  if (!io.promptSecret) {
    throw new CliFailure(
      "no terminal to prompt on; pass --password-stdin and pipe the password in",
    );
  }
  const first = await io.promptSecret("Password: ");
  const second = await io.promptSecret("Repeat password: ");
  if (first !== second) throw new CliFailure("passwords do not match");
  return first;
}

export function registerUserCommands(program: Command, io: UserCliIo): void {
  const user = program
    .command("user")
    .alias("users")
    .description("manage users (works while the server runs)");

  user
    .command("create <username>")
    .description("create a user; the password is prompted for, or read with --password-stdin")
    .option("--admin", "make the user a server administrator", false)
    .option("--password-stdin", "read the password from stdin (one line)", false)
    .action(async (raw: string, opts: { admin: boolean; passwordStdin: boolean }) => {
      const username = normalizeUsername(raw);
      const bad = validateUsername(username);
      if (bad) throw new CliFailure(bad);
      await withCtx(io, () => {}); // fail on a missing database before asking for a password
      const password = await readPassword(io, opts.passwordStdin);
      const weak = validatePassword(password, username);
      if (weak) throw new CliFailure(weak);
      const passwordHash = await hashPassword(password);
      await withCtx(io, (c) => {
        const created = c.svc.users.create({ username, passwordHash, isAdmin: opts.admin });
        c.svc.setup.markCompleted();
        cliAudit(c, "user.create", created, { via: "cli", isAdmin: created.isAdmin });
        io.out(`created ${created.isAdmin ? "admin " : ""}user ${created.username}`);
        const needsTotp =
          c.config.auth.requireTotp === "all" ||
          (c.config.auth.requireTotp === "admins" && created.isAdmin);
        if (needsTotp) {
          io.out("two-factor authentication is required: they set it up at first login");
        }
      });
    });

  user
    .command("list")
    .description("list users")
    .action(() =>
      withCtx(io, (c) => {
        const users = c.svc.users.list();
        io.out(`${users.length} user(s)`);
        for (const u of users) {
          const flags = [
            u.isAdmin ? "admin" : "user",
            u.disabledAt !== null ? "disabled" : "active",
            u.totpEnabledAt !== null ? "2fa" : "no-2fa",
          ];
          io.out(`${u.username}\t${flags.join(" ")}\t${new Date(u.createdAt).toISOString()}`);
        }
      }),
    );

  user
    .command("reset-password <username>")
    .description("print a one-time password reset link (or code); valid 24 hours")
    .action((username: string) =>
      withCtx(io, (c) => {
        const target = mustUser(c, username);
        const { token, expiresAt } = c.svc.resets.create({ userId: target.id, createdBy: null });
        cliAudit(c, "password.reset.create", target);
        if (c.config.publicUrl) {
          io.out(`reset link: ${c.config.publicUrl}/reset/${token}`);
        } else {
          io.err("warning: SB_PUBLIC_URL is not set, so only the code is shown");
          io.out(`reset code: ${token}`);
        }
        io.out(`expires: ${new Date(expiresAt).toISOString()}`);
      }),
    );

  user
    .command("reset-totp <username>")
    .description("turn off two-factor authentication and end all sessions of a user")
    .action((username: string) =>
      withCtx(io, (c) => {
        const target = mustUser(c, username);
        c.svc.mfa.adminReset(target.id);
        cliAudit(c, "totp.reset", target);
        io.out(`two-factor authentication reset for ${target.username}; all their sessions ended`);
      }),
    );

  for (const [name, disable] of [
    ["disable", true],
    ["enable", false],
  ] as const) {
    user
      .command(`${name} <username>`)
      .description(disable ? "disable a user and end their sessions" : "re-enable a user")
      .action((username: string) =>
        withCtx(io, (c) => {
          const target = mustUser(c, username);
          if (disable) c.svc.users.disable(target.id);
          else c.svc.users.enable(target.id);
          cliAudit(c, disable ? "user.disable" : "user.enable", target);
          io.out(`${disable ? "disabled" : "enabled"} ${target.username}`);
        }),
      );
  }

  // --- passkeys (list and remove only: the CLI never registers one) ----------------------------

  user
    .command("passkeys <username>")
    .description("list a user's passkeys (no keys or credential ids are shown)")
    .action((username: string) =>
      withCtx(io, (c) => {
        const target = mustUser(c, username);
        const rows = c.svc.passkeys.listForUser(target.id);
        io.out(`${rows.length} passkey(s) for ${target.username}`);
        const rp = c.config.passkeys;
        for (const p of rows) {
          const iso = (t: number | null) => (t === null ? "never" : new Date(t).toISOString());
          const host = rp.available && rp.rpId === p.rpId ? p.rpId : `${p.rpId} (other host)`;
          io.out(
            [
              p.id,
              p.name,
              `created ${iso(p.createdAt)}`,
              `last used ${iso(p.lastUsedAt)}`,
              p.backedUp ? "synced" : "not synced",
              host,
            ].join("\t"),
          );
        }
      }),
    );

  user
    .command("remove-passkey <username> [id]")
    .description("remove one passkey of a user by its id, or all of them with --all")
    .option("--all", "remove every passkey of the user")
    .action((username: string, id: string | undefined, opts: { all?: boolean }) =>
      withCtx(io, (c) => {
        const target = mustUser(c, username);
        if (opts.all) {
          if (id !== undefined) throw new CliFailure("give either a passkey id or --all, not both");
          const removed = c.svc.passkeys.removeAll(target.id);
          cliAudit(c, "passkey.remove", target, { all: true, removed });
          io.out(`removed ${removed} passkey(s) of ${target.username}`);
          return;
        }
        if (id === undefined)
          throw new CliFailure("give a passkey id (see `user passkeys`) or --all");
        const row = c.svc.passkeys.remove(target.id, id);
        if (!row) throw new CliFailure(`${target.username} has no passkey ${id}`);
        cliAudit(c, "passkey.remove", target, { passkeyId: row.id, name: row.name });
        io.out(`removed passkey "${row.name}" of ${target.username}`);
      }),
    );

  // --- phase 5: allowances and the upload ledger --------------------------------------------------

  user
    .command("quota <username>")
    .description("show or set a user's upload allowance (admins have no limits)")
    .option("--libraries <n>", "libraries the user may create (0 to 1000)")
    .option("--storage <size>", "storage allowance, for example 10GB, 500MB or a byte count")
    .action((username: string, opts: { libraries?: string; storage?: string }) =>
      withCtx(io, (c) => {
        const target = mustUser(c, username);
        const set: Partial<typeof users.$inferInsert> = {};
        if (opts.libraries !== undefined) {
          const n = Number(opts.libraries);
          if (!Number.isInteger(n) || n < 0 || n > 1000) {
            throw new CliFailure("--libraries must be a whole number from 0 to 1000");
          }
          set.maxLibraries = n;
        }
        if (opts.storage !== undefined) set.maxStorageBytes = parseSize(opts.storage);
        let row = target;
        if (Object.keys(set).length > 0) {
          row = c.db
            .update(users)
            .set({ ...set, updatedAt: Date.now() })
            .where(eq(users.id, target.id))
            .returning()
            .get();
          cliAudit(c, "user.update", target, {
            via: "cli",
            maxLibraries: { from: target.maxLibraries, to: row.maxLibraries },
            maxStorageBytes: { from: target.maxStorageBytes, to: row.maxStorageBytes },
          });
        }
        const usage = {
          used: usedBytes(c.db, row.id),
          owned: ownedLibraries(c.db, row.id),
        };
        if (row.isAdmin) io.out(`${row.username}: administrator, no limits`);
        io.out(
          `${row.username}: libraries ${usage.owned} of ${row.maxLibraries}, ` +
            `storage ${formatBytes(usage.used)} of ${formatBytes(row.maxStorageBytes)} used`,
        );
      }),
    );

  // --- phase 6: Google Drive. Nothing here can show or export a credential. ---------------------------

  user
    .command("drive-limit <username> <n>")
    .description(
      "cap a user's Drive libraries (0 to 50), or `default` for SB_DRIVE_MAX_LIBRARIES_PER_USER",
    )
    .action((username: string, n: string) =>
      withCtx(io, (c) => {
        const target = mustUser(c, username);
        let limit: number | null = null;
        if (n !== "default") {
          limit = Number(n);
          if (!Number.isInteger(limit) || limit < 0 || limit > 50) {
            throw new CliFailure("the limit must be a whole number from 0 to 50, or `default`");
          }
        }
        const row = c.db
          .update(users)
          .set({ maxDriveLibraries: limit, updatedAt: Date.now() })
          .where(eq(users.id, target.id))
          .returning()
          .get();
        cliAudit(c, "user.update", target, {
          via: "cli",
          maxDriveLibraries: { from: target.maxDriveLibraries, to: row.maxDriveLibraries },
        });
        io.out(
          `${row.username}: Drive libraries ${limit === null ? "use the server default" : `limited to ${limit}`}` +
            (row.isAdmin ? " (administrators are never limited)" : ""),
        );
      }),
    );

  const drive = program.command("drive").description("Google Drive connections (no secrets shown)");
  drive
    .command("list")
    .description("connection status per user")
    .action(() =>
      withCtx(io, (c) => {
        const rows = c.db.all<{
          id: string;
          username: string;
          mode: string;
          label: string;
          status: string;
          detail: string | null;
          email: string | null;
          libs: number;
        }>(sql`
          SELECT d.id, u.username, d.mode, d.label, d.status, d.status_detail AS detail,
                 COALESCE(d.account_email, d.sa_email) AS email,
                 (SELECT COUNT(*) FROM libraries l WHERE l.credential_id = d.id) AS libs
          FROM drive_credentials d JOIN users u ON u.id = d.user_id ORDER BY u.username, d.created_at`);
        if (rows.length === 0) io.out("no Drive connections");
        for (const r of rows) {
          io.out(
            `${r.id}  ${r.username}  ${r.mode}  "${r.label}"  ${r.status}${r.detail ? ` (${r.detail})` : ""}  ` +
              `${r.email ?? "-"}  ${r.libs} ${r.libs === 1 ? "library" : "libraries"}`,
          );
        }
      }),
    );
  drive
    .command("disconnect <username>")
    .description("wipe a user's Drive credentials locally (run with the server stopped)")
    .option("--connection <id>", "only this connection")
    .option(
      "--revoke",
      "also revoke the refresh token at Google (needs network and the same SB_SECRET_KEY)",
    )
    .action((username: string, opts: { connection?: string; revoke?: boolean }) =>
      withCtx(io, async (c) => {
        const target = mustUser(c, username);
        const rows = c.db.all<{ id: string }>(
          sql`SELECT id FROM drive_credentials WHERE user_id = ${target.id} AND status != 'revoked'
              ${opts.connection ? sql`AND id = ${opts.connection}` : sql``}`,
        );
        if (rows.length === 0) throw new CliFailure("no connected Drive connection matched");
        const svc = opts.revoke
          ? createDrive({
              db: c.db,
              config: c.config.drive,
              secrets: c.svc.secrets,
              metrics: createMetrics({ version: "cli", dbPath: c.config.dbPath }),
              logger: createSilentLogger(),
              version: "cli",
            })
          : null;
        for (const r of rows) {
          let revoked = false;
          if (svc) revoked = (await svc.disconnect(target, r.id)).revoked;
          else {
            // Local wipe: overwrite, then null, every secret column.
            c.db.run(
              sql`UPDATE drive_credentials SET client_enc = 'wiped', refresh_enc = 'wiped' WHERE id = ${r.id}`,
            );
            c.db.run(sql`UPDATE drive_credentials SET client_enc = NULL, refresh_enc = NULL,
              status = 'revoked', status_detail = NULL, updated_at = ${Date.now()} WHERE id = ${r.id}`);
          }
          // Either way: sealed upload-session URIs go and the block cache of its libraries is purged.
          c.db.run(sql`UPDATE upload_files SET remote_session_enc = NULL WHERE upload_id IN
            (SELECT u.id FROM uploads u JOIN libraries l ON l.id = u.library_id WHERE l.credential_id = ${r.id})`);
          for (const l of c.db.all<{ id: string }>(
            sql`SELECT id FROM libraries WHERE credential_id = ${r.id}`,
          )) {
            rmSync(join(c.config.dataDir, "cache", "drive", l.id), {
              recursive: true,
              force: true,
            });
          }
          cliAudit(c, "drive.disconnect_admin", target, { via: "cli", revoked });
          io.out(
            `${r.id}: disconnected${svc ? (revoked ? ", revoked at Google" : ", Google revoke failed") : " locally (not revoked at Google; use --revoke or remove it under Google Account > Security)"}`,
          );
        }
      }),
    );

  const uploads = program.command("uploads").description("upload sessions and the quota ledger");
  uploads
    .command("list")
    .description("open upload sessions of everyone (works while the server runs)")
    .action(() =>
      withCtx(io, (c) => {
        const rows = c.db.all<{
          id: string;
          username: string;
          library: string;
          status: string;
          files: number;
          bytes: number;
          updated_at: number;
        }>(sql`
          SELECT u.id, us.username, l.name AS library, u.status, u.declared_bytes AS bytes,
                 u.updated_at, (SELECT COUNT(*) FROM upload_files f WHERE f.upload_id = u.id) AS files
          FROM uploads u JOIN users us ON us.id = u.user_id JOIN libraries l ON l.id = u.library_id
          WHERE u.status IN ('open', 'completing') ORDER BY u.created_at DESC`);
        if (rows.length === 0) io.out("no open upload sessions");
        for (const r of rows) {
          io.out(
            `${r.id}  ${r.status}  ${r.username}  ${r.library}  ${r.files} files  ${formatBytes(r.bytes)}  ` +
              `last activity ${new Date(r.updated_at).toISOString()}`,
          );
        }
      }),
    );
  uploads
    .command("reconcile")
    .description("free quota of uploaded objects whose library is gone and whose object is gone")
    .option("--user <username>", "only this user")
    .action((opts: { user?: string }) =>
      withCtx(io, async (c) => {
        const target = opts.user ? mustUser(c, opts.user) : undefined;
        // HeadObject only: forced read-only, so it works under SB_S3_READ_ONLY and can never write.
        const storage = createStorage(c.config, undefined, { forceReadOnlyMedia: true });
        const freed = await reconcileLedger(
          {
            db: c.db,
            registry: storage.registry,
            now: Date.now,
          },
          { userId: target?.id },
        );
        io.out(`freed ${freed} ledger ${freed === 1 ? "row" : "rows"}`);
      }),
    );

  program
    .command("setup-token")
    .description("print a fresh first-run setup token (only while no users exist)")
    .action(() =>
      withCtx(io, (c) => {
        const token = c.svc.setup.issueToken();
        if (!token) throw new CliFailure("setup is already complete: users exist");
        io.err("this replaces any earlier setup token, including the one in the server log");
        io.out(token);
      }),
    );
}
