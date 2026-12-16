import { mkdtempSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CreateBucketCommand,
  ListMultipartUploadsCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import type { StartedMinioContainer } from "@testcontainers/minio";
import { type RunningApp, startApp } from "../../src/app.js";
import { hashPassword } from "../../src/auth/password.js";
import { createLogger, createSilentLogger } from "../../src/lib/logger.js";

export const PUBLIC = "https://sb.example.test";
export const PW = "correct horse battery";

export const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const s = createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address() as { port: number };
      s.close(() => resolve(port));
    });
  });

export function s3Admin(c: StartedMinioContainer): S3Client {
  return new S3Client({
    endpoint: c.getConnectionUrl(),
    region: "us-east-1",
    forcePathStyle: true,
    credentials: { accessKeyId: c.getUsername(), secretAccessKey: c.getPassword() },
  });
}

export async function makeBucket(admin: S3Client, name: string): Promise<void> {
  await admin.send(new CreateBucketCommand({ Bucket: name }));
}

export async function listKeys(admin: S3Client, bucket: string, prefix = ""): Promise<string[]> {
  const out: string[] = [];
  let token: string | undefined;
  do {
    const r = await admin.send(
      new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix, ContinuationToken: token }),
    );
    for (const o of r.Contents ?? []) if (o.Key) out.push(o.Key);
    token = r.NextContinuationToken;
  } while (token);
  return out.sort();
}

export async function openMultiparts(admin: S3Client, bucket: string): Promise<number> {
  const r = await admin.send(new ListMultipartUploadsCommand({ Bucket: bucket }));
  return r.Uploads?.length ?? 0;
}

export const putObject = (admin: S3Client, bucket: string, key: string, body: Buffer) =>
  admin.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: body }));

export interface UploadEnvOptions {
  container: StartedMinioContainer;
  bucket?: string;
  dir?: string;
  env?: Record<string, string>;
  fault?: (point: string) => void | Promise<void>;
  stallMs?: number;
}

/** A real app (HTTP on a free port, real MinIO, real ffprobe) driven through `inject`. */
export async function startUploadApp(o: UploadEnvOptions) {
  const dir = o.dir ?? mkdtempSync(join(tmpdir(), "sb-up-"));
  const port = await freePort();
  const app: RunningApp = await startApp({
    logger: process.env.SB_TEST_LOG
      ? createLogger({ level: "warn", pretty: false })
      : createSilentLogger(),
    catchUpDelayMs: 3_600_000,
    uploadsFault: o.fault,
    uploadsStallMs: o.stallMs,
    env: {
      SB_DATA_DIR: dir,
      SB_HOST: "127.0.0.1",
      SB_PORT: String(port),
      SB_S3_ENDPOINT: o.container.getConnectionUrl(),
      SB_S3_BUCKET: o.bucket ?? "media",
      SB_S3_ACCESS_KEY_ID: o.container.getUsername(),
      SB_S3_SECRET_ACCESS_KEY: o.container.getPassword(),
      SB_S3_FORCE_PATH_STYLE: "true",
      SB_SECRET_KEY: "insecure-test-key-do-not-use-in-prod-0123456789",
      SB_PUBLIC_URL: PUBLIC,
      SB_BACKUP_TARGET: "local",
      SB_REQUIRE_TOTP: "none",
      SB_SCAN_ON_START: "false",
      SB_UPLOAD_CHUNK_BYTES: String(5 * 1024 * 1024),
      ...o.env,
    },
  });

  const call = async (
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
    url: string,
    opts: { cookie?: string; body?: unknown; raw?: Buffer; headers?: Record<string, string> } = {},
  ) => {
    const headers: Record<string, string> = { origin: PUBLIC, ...opts.headers };
    if (opts.cookie) headers.cookie = opts.cookie;
    let payload: string | Buffer | undefined;
    if (opts.raw) {
      headers["content-type"] ??= "application/octet-stream";
      payload = opts.raw;
    } else if (opts.body !== undefined) {
      headers["content-type"] = "application/json";
      payload = JSON.stringify(opts.body);
    }
    const res = await app.server.inject({ method, url, headers, payload });
    let json: Record<string, any> = {};
    try {
      json = res.body ? JSON.parse(res.body) : {};
    } catch {
      json = {};
    }
    return { status: res.statusCode, json, headers: res.headers, text: res.body };
  };

  const users = new Map<string, string>();
  const addUser = async (
    username: string,
    opts: { admin?: boolean; maxStorageBytes?: number; maxLibraries?: number } = {},
  ) => {
    const user = app.auth.users.create({
      username,
      passwordHash: await hashPassword(PW),
      isAdmin: opts.admin ?? false,
    });
    if (opts.maxStorageBytes !== undefined || opts.maxLibraries !== undefined) {
      app.uploads.setAllowances(user.id, {
        maxStorageBytes: opts.maxStorageBytes,
        maxLibraries: opts.maxLibraries,
      });
    }
    const login = await app.server.inject({
      method: "POST",
      url: "/api/auth/login",
      headers: { origin: PUBLIC, "content-type": "application/json" },
      payload: JSON.stringify({ username, password: PW }),
    });
    const cookie = String(login.headers["set-cookie"]).split(";")[0] as string;
    users.set(username, cookie);
    return { id: user.id, cookie };
  };

  const library = (name: string, kind: "book" | "music" | "sermon", prefix: string) =>
    app.auth.libraries.create({ name, kind, prefix });

  /** Metrics: sb_s3_requests_total for one client as { op: { outcome: n } }. */
  const s3Ops = async (client: string) => {
    const text = await app.metrics.registry.metrics();
    const out: Record<string, Record<string, number>> = {};
    for (const line of text.split("\n")) {
      const m =
        /^sb_s3_requests_total\{client="([^"]+)",op="([^"]+)",outcome="([^"]+)"\} (\d+)/.exec(line);
      if (!m || m[1] !== client) continue;
      const op = m[2] as string;
      const byOutcome = out[op] ?? {};
      byOutcome[m[3] as string] = Number(m[4]);
      out[op] = byOutcome;
    }
    return out;
  };
  const writeOps = [
    "CreateMultipartUpload",
    "UploadPart",
    "CompleteMultipartUpload",
    "AbortMultipartUpload",
    "CopyObject",
    "DeleteObject",
    "PutObject",
    "DeleteObjects",
  ];
  const writeCalls = async (client: string) => {
    const ops = await s3Ops(client);
    let n = 0;
    for (const w of writeOps) for (const v of Object.values(ops[w] ?? {})) n += v;
    return n;
  };
  const totalCalls = async (client: string) => {
    const ops = await s3Ops(client);
    let n = 0;
    for (const o of Object.values(ops)) for (const v of Object.values(o)) n += v;
    return n;
  };

  const put = (cookie: string, sid: string, fid: string, n: number, buf: Buffer) =>
    call("PUT", `/api/uploads/${sid}/files/${fid}/parts/${n}`, { cookie, raw: buf });

  /** Upload every part of every file (in file order) and return the session. */
  async function sendAll(cookie: string, session: any, files: Buffer[]) {
    const chunk = session.chunkBytes as number;
    for (let i = 0; i < files.length; i++) {
      const buf = files[i] as Buffer;
      const f = session.files[i];
      for (let n = 1; n <= f.chunkCount; n++) {
        const r = await put(cookie, session.id, f.id, n, buf.subarray((n - 1) * chunk, n * chunk));
        if (r.status !== 200) throw new Error(`part ${n} of ${f.name}: ${r.status} ${r.text}`);
      }
    }
  }

  /** Poll until the session and its scan are terminal. */
  async function settle(cookie: string, sid: string, timeoutMs = 60_000) {
    const t0 = Date.now();
    for (;;) {
      const r = await call("GET", `/api/uploads/${sid}`, { cookie });
      const u = r.json.upload;
      if (
        u &&
        !["open", "completing"].includes(u.status) &&
        (u.scan === null || u.scan === "done" || u.scan === "failed")
      ) {
        return u;
      }
      if (Date.now() - t0 > timeoutMs) throw new Error(`session did not settle: ${r.text}`);
      await new Promise((r2) => setTimeout(r2, 100));
    }
  }

  /** Real HTTP PUT that sends only `first` bytes of the body and then hangs up. */
  const droppedPut = (cookie: string, path: string, total: number, first: Buffer) =>
    new Promise<void>((resolve) => {
      const req = httpRequest(
        {
          host: "127.0.0.1",
          port,
          method: "PUT",
          path,
          headers: {
            origin: PUBLIC,
            cookie,
            "content-type": "application/octet-stream",
            "content-length": String(total),
          },
        },
        () => undefined,
      );
      req.on("error", () => resolve());
      req.write(first, () => {
        setTimeout(() => {
          req.destroy();
          setTimeout(resolve, 300);
        }, 100);
      });
    });

  /** Opens a PUT, sends headers and 10 bytes, then holds the connection; caller destroys it. */
  const droppedPutHold = (cookie: string, path: string, total: number) => {
    const req = httpRequest({
      host: "127.0.0.1",
      port,
      method: "PUT",
      path,
      headers: {
        origin: PUBLIC,
        cookie,
        "content-type": "application/octet-stream",
        "content-length": String(total),
      },
    });
    req.on("error", () => undefined);
    req.on("response", (r) => r.resume());
    req.write(Buffer.alloc(10));
    return req;
  };

  /** Sends 10 bytes of a part, then goes silent and waits for the server's answer. */
  const stalledPut = (cookie: string, path: string, total: number) =>
    new Promise<number>((resolve, reject) => {
      const req = httpRequest(
        {
          host: "127.0.0.1",
          port,
          method: "PUT",
          path,
          headers: {
            origin: PUBLIC,
            cookie,
            "content-type": "application/octet-stream",
            "content-length": String(total),
          },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
          req.destroy();
        },
      );
      req.on("error", reject);
      req.write(Buffer.alloc(10));
    });

  return {
    app,
    dir,
    port,
    droppedPutHold,
    stalledPut,
    call,
    addUser,
    library,
    s3Ops,
    writeCalls,
    totalCalls,
    put,
    sendAll,
    settle,
    droppedPut,
    users,
    stop: () => app.stop(),
  };
}

export type UploadApp = Awaited<ReturnType<typeof startUploadApp>>;
