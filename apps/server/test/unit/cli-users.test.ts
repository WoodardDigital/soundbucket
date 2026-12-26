import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { verifyPassword } from "../../src/auth/password.js";
import { runCli } from "../../src/cli.js";
import { openDatabase } from "../../src/db/client.js";
import { migrate } from "../../src/db/migrate.js";
import { acquireLock, lockPath } from "../../src/lib/lock.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sb-cliu-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const env = (extra: Record<string, string> = {}) => ({
  SB_DATA_DIR: dir,
  SB_S3_ENDPOINT: "http://127.0.0.1:9",
  SB_S3_BUCKET: "media",
  SB_S3_ACCESS_KEY_ID: "x",
  SB_S3_SECRET_ACCESS_KEY: "y",
  SB_SECRET_KEY: "insecure-test-key-do-not-use-in-prod-0123456789",
  SB_BACKUP_TARGET: "local",
  SB_PUBLIC_URL: "https://sb.example.test",
  ...extra,
});

function initDb() {
  const o = openDatabase(join(dir, "soundbucket.db"));
  migrate(o.db);
  o.close();
}

async function cli(
  args: string[],
  io: { stdin?: string; prompts?: string[]; envExtra?: Record<string, string> } = {},
) {
  const out: string[] = [];
  const err: string[] = [];
  const prompts = [...(io.prompts ?? [])];
  const asked: string[] = [];
  const code = await runCli(args, {
    out: (l) => out.push(l),
    err: (l) => err.push(l),
    env: env(io.envExtra),
    readStdin: async () => io.stdin ?? "",
    promptSecret: io.prompts
      ? async (q) => {
          asked.push(q);
          return prompts.shift() ?? "";
        }
      : undefined,
  });
  return { code, out: out.join("\n"), err: err.join("\n"), asked };
}

const rows = <T>(sql: string): T[] => {
  const o = openDatabase(join(dir, "soundbucket.db"));
  try {
    return o.sqlite.prepare(sql).all() as T[];
  } finally {
    o.close();
  }
};

const PW = "correct horse battery";

describe("cli user commands", () => {
  it("need an existing database (and never create one)", async () => {
    const r = await cli(["user", "list"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("does not exist");
  });

  it("user create reads the password from stdin, hashes it, and audits as cli", async () => {
    initDb();
    const r = await cli(["user", "create", "Owner", "--admin", "--password-stdin"], {
      stdin: `${PW}\n`,
    });
    expect(r.code).toBe(0);
    expect(r.out).toContain("created admin user owner");
    const [u] = rows<{ username: string; is_admin: number; password_hash: string }>(
      "SELECT * FROM users",
    );
    expect(u).toMatchObject({ username: "owner", is_admin: 1 });
    expect(u?.password_hash).toMatch(/^\$argon2id\$/);
    expect(await verifyPassword(PW, u?.password_hash ?? "")).toBe(true);
    const audit = rows<{ action: string; actor_user_id: string | null; details_json: string }>(
      "SELECT * FROM audit_events",
    );
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ action: "user.create", actor_user_id: null });
    expect(JSON.parse(audit[0]?.details_json ?? "{}")).toMatchObject({ actor: "cli", via: "cli" });
    expect(JSON.stringify(audit)).not.toContain(PW);
    // setup is now complete: the setup token path is closed
    expect((await cli(["setup-token"])).code).toBe(1);
  });

  it("user create prompts twice without echo on a terminal; mismatches and weak passwords fail", async () => {
    initDb();
    const ok = await cli(["user", "create", "alice"], { prompts: [PW, PW] });
    expect(ok.code).toBe(0);
    expect(ok.asked).toEqual(["Password: ", "Repeat password: "]);
    expect(ok.out).not.toContain(PW);
    const mismatch = await cli(["user", "create", "bobby"], {
      prompts: [PW, "something else entirely"],
    });
    expect(mismatch.code).toBe(1);
    expect(mismatch.err).toContain("do not match");
    const weak = await cli(["user", "create", "carol"], {
      stdin: "short\n",
      prompts: undefined,
      envExtra: {},
    });
    expect(weak.code).toBe(1); // no terminal and no --password-stdin
    const weak2 = await cli(["user", "create", "carol", "--password-stdin"], { stdin: "short\n" });
    expect(weak2.code).toBe(1);
    expect(weak2.err).toContain("at least 12");
    const dup = await cli(["user", "create", "ALICE", "--password-stdin"], { stdin: `${PW}\n` });
    expect(dup.code).toBe(1);
    expect(dup.err).toContain("already taken");
    const badName = await cli(["user", "create", "x", "--password-stdin"], { stdin: `${PW}\n` });
    expect(badName.code).toBe(1);
    expect(rows("SELECT id FROM users")).toHaveLength(1);
  });

  it("user passkeys lists and remove-passkey removes, audited as cli", async () => {
    initDb();
    await cli(["user", "create", "alice", "--password-stdin"], { stdin: `${PW}\n` });
    const o = openDatabase(join(dir, "soundbucket.db"));
    const uid = (o.sqlite.prepare("SELECT id FROM users").get() as { id: string }).id;
    const ins = o.sqlite.prepare(
      "INSERT INTO passkeys (id, user_id, credential_id, public_key, sign_count, aaguid, device_type, backed_up, user_handle, rp_id, name, created_at) VALUES (?, ?, ?, x'01', 0, 'z', 'multi_device', ?, 'h', ?, ?, 1)",
    );
    ins.run("pk-1", uid, "secret-cred-1", 1, "sb.example.test", "Phone");
    ins.run("pk-2", uid, "secret-cred-2", 0, "old.example.test", "Key");
    ins.run("pk-3", uid, "secret-cred-3", 0, "sb.example.test", "Laptop");
    o.close();

    const list = await cli(["user", "passkeys", "alice"]);
    expect(list.code).toBe(0);
    expect(list.out).toContain("3 passkey(s) for alice");
    expect(list.out).toMatch(/pk-1\tPhone\tcreated .*\tlast used never\tsynced\tsb\.example\.test/);
    expect(list.out).toContain("old.example.test (other host)");
    expect(list.out).not.toContain("secret-cred");

    const one = await cli(["user", "remove-passkey", "alice", "pk-1"]);
    expect(one.code).toBe(0);
    expect(one.out).toContain('removed passkey "Phone"');
    expect((await cli(["user", "remove-passkey", "alice", "pk-1"])).code).toBe(1);
    expect((await cli(["user", "remove-passkey", "alice"])).code).toBe(1);
    const all = await cli(["user", "remove-passkey", "alice", "--all"]);
    expect(all.out).toContain("removed 2 passkey(s)");
    expect(rows("SELECT id FROM passkeys")).toEqual([]);
    const audit = rows<{ action: string; details_json: string }>(
      "SELECT action, details_json FROM audit_events WHERE action = 'passkey.remove'",
    ).map((r) => JSON.parse(r.details_json));
    expect(audit[0]).toMatchObject({ actor: "cli", passkeyId: "pk-1", name: "Phone" });
    expect(audit[1]).toMatchObject({ actor: "cli", all: true, removed: 2 });
  });

  it("list, disable, enable, with the last-admin guard", async () => {
    initDb();
    await cli(["user", "create", "owner", "--admin", "--password-stdin"], { stdin: `${PW}\n` });
    await cli(["user", "create", "alice", "--password-stdin"], { stdin: `${PW}\n` });
    const list = await cli(["user", "list"]);
    expect(list.out).toContain("2 user(s)");
    expect(list.out).toMatch(/owner\tadmin active no-2fa/);
    expect(list.out).toMatch(/alice\tuser active no-2fa/);

    expect((await cli(["user", "disable", "alice"])).code).toBe(0);
    expect(
      rows<{ disabled_at: number | null }>(
        "SELECT disabled_at FROM users WHERE username='alice'",
      )[0]?.disabled_at,
    ).not.toBeNull();
    expect((await cli(["user", "list"])).out).toMatch(/alice\tuser disabled/);
    expect((await cli(["user", "enable", "alice"])).code).toBe(0);

    const last = await cli(["user", "disable", "owner"]);
    expect(last.code).toBe(1);
    expect(last.err).toContain("last active admin");
    expect((await cli(["user", "disable", "ghost"])).err).toContain("no such user");
    const actions = rows<{ action: string; actor_user_id: string | null }>(
      "SELECT action, actor_user_id FROM audit_events",
    );
    expect(actions.map((a) => a.action)).toEqual(
      expect.arrayContaining(["user.disable", "user.enable"]),
    );
    expect(actions.every((a) => a.actor_user_id === null)).toBe(true);
  });

  it("reset-password prints a link built from SB_PUBLIC_URL (or the code) and audits", async () => {
    initDb();
    await cli(["user", "create", "alice", "--password-stdin"], { stdin: `${PW}\n` });
    const r = await cli(["user", "reset-password", "alice"]);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/reset link: https:\/\/sb\.example\.test\/reset\/[A-Za-z0-9_-]{43}/);
    expect(r.out).toContain("expires:");
    expect(rows("SELECT id FROM password_resets")).toHaveLength(1);
    expect(
      rows<{ action: string }>("SELECT action FROM audit_events").map((a) => a.action),
    ).toContain("password.reset.create");
    // SB_PUBLIC_URL is required now: the CLI refuses to run without it.
    const noUrl = await cli(["user", "reset-password", "alice"], {
      envExtra: { SB_PUBLIC_URL: "" },
    });
    expect(noUrl.code).not.toBe(0);
    expect(noUrl.err).toContain("SB_PUBLIC_URL");
  });

  it("reset-totp clears 2FA and recovery codes, revokes sessions, audits", async () => {
    initDb();
    await cli(["user", "create", "alice", "--password-stdin"], { stdin: `${PW}\n` });
    const o = openDatabase(join(dir, "soundbucket.db"));
    const id = (o.sqlite.prepare("SELECT id FROM users").get() as { id: string }).id;
    const now = Date.now();
    o.sqlite
      .prepare("UPDATE users SET totp_secret_enc='v1:a:b:c', totp_enabled_at=? WHERE id=?")
      .run(now, id);
    o.sqlite.prepare("INSERT INTO recovery_codes (user_id, code_hmac) VALUES (?, 'x')").run(id);
    o.sqlite
      .prepare(
        "INSERT INTO sessions (id,user_id,token_hash,kind,created_at,last_seen_at,idle_expires_at,absolute_expires_at) VALUES ('s1',?, 'h','web',?,?,?,?)",
      )
      .run(id, now, now, now + 1e9, now + 1e9);
    o.close();
    const r = await cli(["user", "reset-totp", "alice"]);
    expect(r.code).toBe(0);
    expect(
      rows<{ totp_enabled_at: number | null }>("SELECT totp_enabled_at FROM users")[0]
        ?.totp_enabled_at,
    ).toBeNull();
    expect(rows("SELECT id FROM recovery_codes")).toHaveLength(0);
    expect(
      rows<{ revoked_at: number | null }>("SELECT revoked_at FROM sessions")[0]?.revoked_at,
    ).not.toBeNull();
    expect(
      rows<{ action: string }>("SELECT action FROM audit_events").map((a) => a.action),
    ).toContain("totp.reset");
  });

  it("setup-token prints a fresh token while no user exists", async () => {
    initDb();
    const a = await cli(["setup-token"]);
    const b = await cli(["setup-token"]);
    expect(a.code).toBe(0);
    expect(a.out).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(b.out).not.toBe(a.out);
  });

  it("does not take the process lock (works while the server holds it)", async () => {
    initDb();
    const lock = acquireLock(lockPath(dir));
    try {
      const r = await cli(["user", "create", "alice", "--password-stdin"], { stdin: `${PW}\n` });
      expect(r.code).toBe(0);
      expect((await cli(["user", "list"])).code).toBe(0);
    } finally {
      lock.release();
    }
  });

  it("works against a database a server has open (WAL, second writer)", async () => {
    initDb();
    const server = openDatabase(join(dir, "soundbucket.db"));
    try {
      server.sqlite.exec("BEGIN IMMEDIATE");
      server.sqlite.exec("COMMIT");
      const r = await cli(["user", "create", "alice", "--password-stdin"], { stdin: `${PW}\n` });
      expect(r.code).toBe(0);
      expect(server.sqlite.prepare("SELECT count(*) AS n FROM users").get()).toEqual({ n: 1 });
    } finally {
      server.close();
    }
  });
});
