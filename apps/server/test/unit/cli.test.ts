import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runCli } from "../../src/cli.js";
import { acquireLock, lockHolder, lockPath } from "../../src/lib/lock.js";
import { holdLockInChild } from "../helpers/lock-child.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sb-cli-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const baseEnv = () => ({
  SB_DATA_DIR: dir,
  SB_S3_ENDPOINT: "http://127.0.0.1:9",
  SB_S3_BUCKET: "media",
  SB_S3_ACCESS_KEY_ID: "AKIDSECRET",
  SB_S3_SECRET_ACCESS_KEY: "shhh-secret",
  SB_SECRET_KEY: "insecure-test-key-do-not-use-in-prod-0123456789",
  SB_PUBLIC_URL: "https://sb.example.test",
  SB_BACKUP_TARGET: "local",
});

async function cli(args: string[], env: NodeJS.ProcessEnv = baseEnv()) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(args, { out: (l) => out.push(l), err: (l) => err.push(l), env });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

describe("cli", () => {
  it("config check prints redacted config, exit 0", async () => {
    const r = await cli(["config", "check"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain('"bucket": "media"');
    expect(r.out).not.toContain("AKIDSECRET");
    expect(r.out).not.toContain("shhh-secret");
    expect(r.err).toContain("warning");
  });

  it("config errors exit 2", async () => {
    const r = await cli(["config", "check"], {});
    expect(r.code).toBe(2);
    expect(r.err).toContain("SB_S3_ENDPOINT");
  });

  it("unknown command / bad options exit 2", async () => {
    expect((await cli(["bogus"])).code).toBe(2);
    expect((await cli(["storage", "check", "--max-objects", "0"])).code).toBe(2);
  });

  it("backup list works on an empty local store", async () => {
    const r = await cli(["backup", "list"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("0 backup(s)");
  });

  it("backup create fails (1) when there is no database", async () => {
    const r = await cli(["backup", "create"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("does not exist");
  });

  it("backup verify with no backups fails (1)", async () => {
    expect((await cli(["backup", "verify"])).code).toBe(1);
  });

  it("restore refuses while a live process holds the lock", async () => {
    const lock = acquireLock(lockPath(dir));
    try {
      const r = await cli(["restore"]);
      expect(r.code).toBe(1);
      expect(r.err).toContain("running");
    } finally {
      lock.release();
    }
  });

  it("restore refuses while another process holds the lock", async () => {
    const child = await holdLockInChild(lockPath(dir));
    try {
      const r = await cli(["restore"]);
      expect(r.code).toBe(1);
      expect(r.err).toContain(`running (pid ${child.pid})`);
    } finally {
      child.kill("SIGKILL");
    }
  }, 20_000);

  it("restore with no backups fails (1) and releases the lock it took", async () => {
    expect((await cli(["restore"])).code).toBe(1);
    expect(lockHolder(lockPath(dir))).toBeNull();
  });

  it("storage check treats an unsupported CORS endpoint (501) as informational, exit 0", async () => {
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://x");
      if (url.searchParams.has("cors")) {
        res.writeHead(501, { "content-type": "application/xml" });
        res.end("<Error><Code>NotImplemented</Code><Message>not implemented</Message></Error>");
      } else if (req.method === "HEAD") {
        res.writeHead(200).end();
      } else {
        res.writeHead(200, { "content-type": "application/xml" });
        res.end(
          '<?xml version="1.0"?><ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>',
        );
      }
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const port = (server.address() as AddressInfo).port;
      const r = await cli(["storage", "check"], {
        ...baseEnv(),
        SB_S3_ENDPOINT: `http://127.0.0.1:${port}`,
        SB_S3_FORCE_PATH_STYLE: "true",
      });
      expect(r.code).toBe(0);
      expect(r.out).toContain("does not support CORS policies");
      expect(r.out).toContain("does not require bucket CORS");
      expect(r.out).not.toContain("Optional CORS configuration");
      expect(r.out).not.toContain("CORSRules");
    } finally {
      server.close();
    }
  });
});
