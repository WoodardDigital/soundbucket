import { join } from "node:path";
import type { LightMyRequestResponse } from "fastify";
import { type Logger, pino } from "pino";
import { normalizeAdminMode } from "../../src/auth/oauth.js";
import { hashPassword } from "../../src/auth/password.js";
import { timeStep, totpAt } from "../../src/auth/totp.js";
import type { Config } from "../../src/config.js";
import type { DriveService } from "../../src/drive/index.js";
import { buildServer, type ServerDeps } from "../../src/http/server.js";
import type { PrefixProbe } from "../../src/http/session.js";
import { createMetrics } from "../../src/metrics.js";
import type { SafeFetch } from "../../src/podcasts/safe-fetch.js";
import { type AuthEnv, makeAuthEnv } from "./auth-env.js";

export const PUBLIC_URL = "https://sb.example.test";
export const PASSWORD = "correct horse battery";

export interface HttpEnvOptions {
  auth?: Partial<Config["auth"]>;
  /** `null` = SB_PUBLIC_URL unset. */
  publicUrl?: string | null;
  media?: PrefixProbe;
  trustedProxies?: string[];
  clientIpHeader?: string;
  secretKey?: string;
  /** Phase 9a: mount the OAuth endpoints (`SB_MCP=on`). `admin` defaults to true. */
  mcp?: { admin?: boolean | "on" | "read" | "off" };
  /** Phase 9a: the SSRF-guarded fetch for Client ID Metadata Documents. */
  oauthFetch?: SafeFetch;
  /** Phase 2 media routes: built from the env's DB and auth services. */
  mediaDeps?: (env: AuthEnv) => ServerDeps["media"];
  web?: ServerDeps["web"];
  libraryCreated?: (library: { id: string; kind: string }) => void;
  /** Phase 6: build the Drive service over the env's DB (routes are mounted when given). */
  drive?: (d: {
    env: AuthEnv;
    metrics: ReturnType<typeof createMetrics>;
    logger: Logger<never>;
  }) => DriveService;
  /** Phase 6: the uploads service (routes are mounted when given together with `uploadChunkBytes`). */
  uploads?: () => NonNullable<NonNullable<ServerDeps["auth"]>["uploads"]>;
  uploadChunkBytes?: number;
  /** Phase 7: the Lidarr routes' dependencies (mounted when given). */
  lidarr?: (env: AuthEnv) => ServerDeps["lidarr"];
  /** `SB_ANDROID_CERT_SHA256` as seen by the auth routes (App Links). */
  androidCertSha256?: string[];
  /** Add routes (e.g. probes for authorization helpers) before the server is first used. */
  configure?: (app: ReturnType<typeof buildServer>) => void;
}

export interface CallOptions {
  body?: unknown;
  cookie?: string;
  bearer?: string;
  /** Peer address of the (fake) TCP connection. */
  ip?: string;
  /** Origin header; defaults to the public URL whenever a cookie is sent. */
  origin?: string | null;
  headers?: Record<string, string>;
}

export interface Account {
  id: string;
  username: string;
  password: string;
}

/** App + auth services over a temp DB with a fake clock; requests via `inject`. */
export function makeHttpEnv(opts: HttpEnvOptions = {}) {
  // Mutable on purpose: tests flip `mcp.admin` to see the server-wide switch take effect.
  const mcp: Config["mcp"] = {
    enabled: opts.mcp !== undefined,
    admin: normalizeAdminMode(opts.mcp?.admin ?? true),
  };
  const env: AuthEnv = makeAuthEnv(
    { cookieSecure: opts.publicUrl !== null, ...opts.auth },
    opts.secretKey,
    mcp,
  );
  const publicUrl = opts.publicUrl === null ? undefined : (opts.publicUrl ?? PUBLIC_URL);
  const logs: Record<string, unknown>[] = [];
  const logger = pino(
    { level: "info" },
    { write: (line: string) => void logs.push(JSON.parse(line)) },
  );
  const metrics = createMetrics({ version: "test", dbPath: join(process.cwd(), "unused.db") });
  const media: PrefixProbe = opts.media ?? {
    list: async function* () {
      yield { key: "x" };
    },
  };
  const mediaDeps = opts.mediaDeps?.(env);
  const app = buildServer({
    logger,
    metrics,
    version: "test",
    readiness: async () => ({
      status: "ok",
      checks: {} as never,
    }),
    trustedProxies: opts.trustedProxies,
    clientIpHeader: opts.clientIpHeader,
    media: mediaDeps,
    web: opts.web,
    uploadChunkBytes: opts.uploadChunkBytes,
    lidarr: opts.lidarr?.(env),
    auth: {
      services: env.svc,
      config: {
        publicUrl,
        auth: env.authConfig,
        mcp,
        plays: { minSeconds: 30 },
        androidCertSha256: opts.androidCertSha256,
      },
      oauth: { fetch: opts.oauthFetch },
      media,
      metrics,
      libraryCreated: opts.libraryCreated,
      drive: opts.drive?.({ env, metrics, logger }),
      uploads: opts.uploads?.(),
      usage: mediaDeps?.usage,
    },
  });

  opts.configure?.(app);

  async function call(
    method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE",
    url: string,
    o: CallOptions = {},
    // biome-ignore lint/suspicious/noExplicitAny: test helper; responses are inspected loosely
  ): Promise<LightMyRequestResponse & { body: string; json<T = any>(): T }> {
    const headers: Record<string, string> = { ...o.headers };
    if (o.cookie) headers.cookie = o.cookie;
    if (o.bearer) headers.authorization = `Bearer ${o.bearer}`;
    const origin = o.origin === undefined ? (o.cookie && publicUrl ? publicUrl : null) : o.origin;
    if (origin) headers.origin = origin;
    if (o.cookie && !publicUrl && !headers["x-soundbucket-client"] && o.origin !== null) {
      headers["x-soundbucket-client"] = "web";
    }
    const res = await app.inject({
      method,
      url,
      headers,
      remoteAddress: o.ip,
      ...(o.body !== undefined ? { payload: o.body as object } : {}),
    });
    return res as never;
  }

  const api = {
    get: (url: string, o?: CallOptions) => call("GET", url, o),
    post: (url: string, body?: unknown, o: CallOptions = {}) => call("POST", url, { ...o, body }),
    patch: (url: string, body: unknown, o: CallOptions = {}) => call("PATCH", url, { ...o, body }),
    put: (url: string, body: unknown, o: CallOptions = {}) => call("PUT", url, { ...o, body }),
    delete: (url: string, o?: CallOptions) => call("DELETE", url, o),
  };

  /** Create a user directly (fast path; real argon2 hash). */
  async function addUser(
    username: string,
    o: { admin?: boolean; password?: string } = {},
  ): Promise<Account> {
    const password = o.password ?? PASSWORD;
    const user = env.svc.users.create({
      username,
      passwordHash: await hashPassword(password),
      isAdmin: o.admin ?? false,
    });
    return { id: user.id, username, password };
  }

  const cookieOf = (res: LightMyRequestResponse): string => {
    const raw = res.headers["set-cookie"];
    // `__Host-sb_session` over https (the default here), `sb_session` over plain http.
    const line = (Array.isArray(raw) ? raw : [raw]).find((c) =>
      /^(__Host-)?sb_session=[^;]/.test(c ?? ""),
    );
    if (!line) throw new Error("no session cookie in response");
    return line.split(";")[0] as string;
  };

  /** Password login as a web client; returns the cookie ("__Host-sb_session=...") and the response. */
  async function login(a: Pick<Account, "username" | "password">, o: CallOptions = {}) {
    const res = await api.post(
      "/api/auth/login",
      { username: a.username, password: a.password },
      o,
    );
    if (res.statusCode !== 200) throw new Error(`login failed: ${res.statusCode} ${res.body}`);
    return { res, cookie: res.headers["set-cookie"] ? cookieOf(res) : "" };
  }

  /** Device login; returns the bearer token. */
  async function loginDevice(a: Pick<Account, "username" | "password">, o: CallOptions = {}) {
    const res = await api.post(
      "/api/auth/login",
      { username: a.username, password: a.password, client: "device", deviceName: "test phone" },
      o,
    );
    if (res.statusCode !== 200) throw new Error(`login failed: ${res.statusCode} ${res.body}`);
    return { res, token: res.json().token as string };
  }

  const totpNow = (secret: string, stepOffset = 0) =>
    totpAt(secret, (timeStep(env.clock.t) + stepOffset) * 30_000);

  /**
   * Step-up fields for an admin action: the password and, given the caller's TOTP secret, a code
   * of the next 30 s step (the clock moves on, since a code is accepted only once).
   */
  const stepUp = (secret?: string, password: string = PASSWORD) => {
    if (secret === undefined) return { currentPassword: password };
    env.clock.t += 30_000;
    return { currentPassword: password, totpCode: totpNow(secret) };
  };

  /** Enrol TOTP for a signed-in session; returns secret and recovery codes. */
  async function enrolTotp(auth: CallOptions, password: string = PASSWORD) {
    const begin = await api.post("/api/me/totp/begin", { password }, auth);
    if (begin.statusCode !== 200) throw new Error(`begin failed: ${begin.body}`);
    const secret = begin.json().secret as string;
    const confirm = await api.post("/api/me/totp/confirm", { code: totpNow(secret) }, auth);
    if (confirm.statusCode !== 200) throw new Error(`confirm failed: ${confirm.body}`);
    return { secret, recoveryCodes: confirm.json().recoveryCodes as string[] };
  }

  const auditActions = () =>
    (
      env.opened.sqlite.prepare("SELECT action FROM audit_events ORDER BY id").all() as {
        action: string;
      }[]
    ).map((r) => r.action);

  return {
    ...env,
    app,
    api,
    mcp,
    metrics,
    logs,
    publicUrl,
    addUser,
    login,
    loginDevice,
    cookieOf,
    totpNow,
    stepUp,
    enrolTotp,
    auditActions,
    async cleanup() {
      await app.close();
      env.cleanup();
    },
  };
}

export type HttpEnv = ReturnType<typeof makeHttpEnv>;

/** Wall-clock milliseconds of `fn`. */
export async function timed(fn: () => Promise<unknown>): Promise<number> {
  const t = performance.now();
  await fn();
  return performance.now() - t;
}
