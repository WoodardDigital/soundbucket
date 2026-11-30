/**
 * Fake Google OAuth 2.0 and Drive v3 under /google/*. A port of the in-process fake at
 * apps/server/test/helpers/fake-drive.ts (same shapes, same quirks) onto the shared fakes server:
 * consent page with PKCE, token (code, refresh, service-account JWT), revoke, about, files, drives,
 * changes, media with Range, resumable uploads, and fault injection through the control API.
 *
 * Two kinds of URL leave this module. Browser-facing ones (the consent form) are always relative,
 * because the browser reaches the fakes through a different host and port than the server does.
 * Server-to-server ones (the resumable upload Location) use config.googleBase.
 */
import {
  createHash,
  createPublicKey,
  generateKeyPairSync,
  createVerify,
  type KeyObject,
  randomBytes,
  randomUUID,
} from "node:crypto";
import { accessSync, constants, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Catalog, GoogleSeedFile } from "./catalog.ts";
import type { Config } from "./config.ts";
import { parseRange, sendBuffer, sendJson } from "./http.ts";
import { ControlError } from "./lidarr.ts";
import { makeJpeg, makeMp3 } from "./media.ts";

export const FOLDER = "application/vnd.google-apps.folder";
const SEED_TIME = "2026-11-01T00:00:00.000Z";
const BLOCK = 256 * 1024;

const SCOPE_PREFIX = "https://www.googleapis.com/auth/";
const KNOWN_SCOPES = new Set([
  `${SCOPE_PREFIX}drive`,
  `${SCOPE_PREFIX}drive.file`,
  `${SCOPE_PREFIX}drive.readonly`,
  `${SCOPE_PREFIX}drive.metadata.readonly`,
  "openid",
  "email",
  "profile",
]);
const PROMPTS = new Set(["none", "consent", "select_account"]);

export interface FakeAccount {
  email: string;
  permissionId: string;
  displayName?: string;
}

export interface FakeFile {
  id: string;
  name: string;
  mimeType: string;
  parents: string[];
  size?: number;
  md5Checksum?: string;
  trashed: boolean;
  appProperties: Record<string, string>;
  driveId?: string;
  /** Matches the `sharedWithMe` query term. */
  sharedWithMe?: boolean;
  canAddChildren: boolean;
  createdTime: string;
  modifiedTime: string;
  /** Client id that created it (`drive.file` tokens see only these); null = made in the Drive UI. */
  createdByClient: string | null;
  content?: Buffer;
}

interface TokenInfo {
  kind: "oauth" | "sa";
  clientId: string | null;
  scopes: string[];
  account: FakeAccount;
  expired: boolean;
  expiresAt: number;
  /** Refresh token it came from; revoking that revokes this. */
  grant: string | null;
  revoked: boolean;
}

interface Fault {
  /** Matches `METHOD /path` with the `/google` prefix removed and no query. */
  match: RegExp;
  matchSource: string;
  status: number;
  body?: unknown;
  headers?: Record<string, string>;
  times: number;
}

interface UploadSession {
  name: string;
  parent: string;
  mimeType: string;
  appProperties: Record<string, string>;
  total: number;
  received: Buffer;
  clientId: string | null;
  /** `fields` of the session start request; Google keeps it for the final response. */
  fields: string;
  fileId?: string;
}

const slug = (s: string): string =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
const esc = (s: string): string =>
  s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const mask = (t: string): string => `${t.slice(0, 10)}...(${t.length} chars)`;

function readRaw(req: IncomingMessage, max = 64 * 1024 * 1024): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let n = 0;
    req.on("data", (c: Buffer) => {
      n += c.length;
      if (n > max) {
        reject(new Error("body too large"));
        req.destroy();
      } else chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

/** Presets for `POST /__control/google/fault`: the reason strings the server's classifier maps. */
const PRESETS: Record<string, { status: number; reason: string }> = {
  rate_limit: { status: 429, reason: "rateLimitExceeded" },
  user_rate_limit: { status: 403, reason: "userRateLimitExceeded" },
  expired_token: { status: 401, reason: "authError" },
  quota_exceeded: { status: 403, reason: "quotaExceeded" },
  daily_limit: { status: 403, reason: "dailyLimitExceeded" },
  storage_full: { status: 403, reason: "storageQuotaExceeded" },
  download_quota: { status: 403, reason: "downloadQuotaExceeded" },
  gone: { status: 410, reason: "gone" },
  server_error: { status: 503, reason: "backendError" },
};

export class GoogleFake {
  readonly files = new Map<string, FakeFile>();
  private account!: FakeAccount;
  private rootId = "";
  private myDriveRoot = "root-testbed-my-drive";
  private sharedDrives: { id: string; name: string }[] = [];
  private faults: Fault[] = [];
  private seq = 0;
  private changeLog: { seq: number; fileId: string }[] = [];
  private removedIds = new Set<string>();
  private minChangeToken = 0;
  private cutMedia: { bytes: number; times: number }[] = [];
  private cutUpload: { commitBytes: number; times: number }[] = [];
  private mediaDelayMs = 0;
  private codes = new Map<
    string,
    {
      clientId: string;
      challenge: string;
      scopes: string[];
      account: FakeAccount;
      redirectUri: string;
      refresh: boolean;
    }
  >();
  private refresh = new Map<
    string,
    { clientId: string; scopes: string[]; account: FakeAccount; revoked: boolean }
  >();
  private tokens = new Map<string, TokenInfo>();
  private sessions = new Map<string, UploadSession>();
  private revokedCount = 0;
  private saEmail = "";
  private saPublicKey: KeyObject | null = null;
  private saPrivateKeyId = "";
  private saJson = "";
  private content = new Map<string, Buffer>();
  enabled = false;

  private readonly config: Config;
  private readonly catalog: Catalog;

  constructor(config: Config, catalog: Catalog) {
    this.config = config;
    this.catalog = catalog;
  }

  // --- start up -------------------------------------------------------------------------------------

  /** Load the service-account key and generate the seed audio once. No-op without a catalog section. */
  async init(): Promise<void> {
    const g = this.catalog.google;
    if (!g) return;
    this.enabled = true;
    const keyPath = this.ensureServiceAccountFile();
    this.saJson = readFileSync(keyPath, "utf8");
    const key = JSON.parse(this.saJson) as {
      client_email: string;
      private_key: string;
      private_key_id?: string;
    };
    this.saEmail = key.client_email;
    this.saPrivateKeyId = key.private_key_id ?? "";
    if (g.serviceAccountEmail !== key.client_email) {
      throw new Error(
        `google: catalog serviceAccountEmail ${g.serviceAccountEmail} does not match the key file (${key.client_email})`,
      );
    }
    this.saPublicKey = createPublicKey(key.private_key);
    const all = [...g.files, ...g.sharedDrive.files];
    const bufs = await Promise.all(all.map((f) => this.makeContent(f)));
    all.forEach((f, i) => {
      this.content.set(f.path, bufs[i] as Buffer);
    });
    this.reset();
  }

  /** The key file text, for the seeder (it uploads it to SoundBucket as a service-account credential). */
  serviceAccountJson(): string {
    if (!this.enabled) throw new ControlError(404, "google is not configured in the catalog");
    return this.saJson;
  }

  /**
   * Load the service-account key from the state dir, generating it on first start. The key is never
   * committed: it is test-only, but a PEM in the tree trips every secret scanner.
   */
  private ensureServiceAccountFile(): string {
    const log = (m: string) => {
      if (this.config.logLevel !== "silent") console.log(`[fakes] ${m}`);
    };
    let path = this.config.googleServiceAccountPath;
    if (!path) {
      let dir = this.config.stateDir;
      try {
        mkdirSync(dir, { recursive: true });
        accessSync(dir, constants.W_OK);
      } catch {
        dir = join(tmpdir(), `sbfakes-state-${process.getuid?.() ?? "u"}`);
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        log(`state dir ${this.config.stateDir} is not writable; using ${dir}`);
      }
      path = join(dir, "google-service-account.json");
    }
    if (existsSync(path)) {
      log(`google service-account key: reusing ${path}`);
      return path;
    }
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const key = {
      _testbed_warning:
        "TEST-ONLY KEY. Generated at first start by the SoundBucket test bed fake Google (testbed/fakes). It grants nothing anywhere real and must never be used with real Google.",
      type: "service_account",
      project_id: "sb-testbed-project",
      private_key_id: "testbed-key-0001",
      private_key: privateKey.export({ type: "pkcs8", format: "pem" }),
      client_email: "sb-testbed@sb-testbed-project.iam.gserviceaccount.com",
      client_id: "100000000000000000001",
      auth_uri: "https://fakes.testbed/google/o/oauth2/v2/auth",
      token_uri: `${this.config.googleBase}/token`,
    };
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${JSON.stringify(key, null, 2)}\n`, { mode: 0o600 });
    log(`google service-account key: generated ${path}`);
    return path;
  }

  private async makeContent(f: GoogleSeedFile): Promise<Buffer> {
    const cat = this.catalog;
    if (f.kind === "music") {
      const album = cat.albums.find((a) => a.mbid === f.album);
      const artist = cat.artists.find((a) => a.mbid === album?.artistMbid);
      const i = (f.track ?? 1) - 1;
      const t = album?.tracks[i];
      if (!album || !artist || !t) throw new Error(`google seed: bad music ref ${f.path}`);
      return makeMp3({
        seconds: Math.min(t.seconds, 6),
        frequency: 220 + 55 * i,
        cover: await makeJpeg(album.mbid, 300),
        tags: {
          title: t.title,
          artist: artist.name,
          album_artist: artist.name,
          album: album.title,
          track: `${i + 1}/${album.tracks.length}`,
          disc: "1/1",
          date: String(album.year),
          "MusicBrainz Release Group Id": album.mbid,
          "MusicBrainz Album Id": album.releaseMbid,
          "MusicBrainz Artist Id": artist.mbid,
          "MusicBrainz Album Artist Id": artist.mbid,
        },
      });
    }
    if (f.kind === "audiobook") {
      const b = cat.audiobooks.find((x) => x.asin === f.asin);
      if (!b) throw new Error(`google seed: bad audiobook ref ${f.path}`);
      // Tags as the README says: asin present; narrator, series, date, description left unset.
      return makeMp3({
        seconds: Math.min(b.seconds, 8),
        frequency: 180,
        tags: { title: b.title, artist: b.author, album: b.title, asin: b.asin },
      });
    }
    const p = cat.podcasts.find((x) => x.id === f.podcast);
    const ep = p?.episodes.find((e) => e.guid === f.guid);
    if (!p || !ep) throw new Error(`google seed: bad podcast ref ${f.path}`);
    return makeMp3({
      seconds: Math.min(ep.seconds, 8),
      frequency: 330,
      tags: { title: ep.title, artist: p.author, album: p.title },
    });
  }

  /** Back to the catalog's seed: files, tokens, codes, sessions and faults. Page tokens go stale. */
  reset(): void {
    const g = this.catalog.google;
    if (!g) return;
    this.files.clear();
    this.changeLog = [];
    this.removedIds.clear();
    this.faults = [];
    this.cutMedia = [];
    this.cutUpload = [];
    this.mediaDelayMs = 0;
    this.codes.clear();
    this.refresh.clear();
    this.tokens.clear();
    this.sessions.clear();
    this.revokedCount = 0;
    this.account = { ...g.account };
    this.rootId = g.rootFolder.id;
    this.sharedDrives = [{ id: g.sharedDrive.id, name: g.sharedDrive.name }];

    this.put({ id: this.myDriveRoot, name: "My Drive", mimeType: FOLDER });
    this.put({
      id: g.rootFolder.id,
      name: g.rootFolder.name,
      mimeType: FOLDER,
      parents: [this.myDriveRoot],
      sharedWithMe: true,
    });
    this.seedFiles(g.rootFolder.id, g.rootFolder.name, g.files);
    const sd = g.sharedDrive;
    this.put({ id: sd.id, name: sd.name, mimeType: FOLDER, driveId: sd.id });
    this.put({
      id: sd.folder.id,
      name: sd.folder.name,
      mimeType: FOLDER,
      parents: [sd.id],
      driveId: sd.id,
    });
    this.seedFiles(sd.folder.id, sd.folder.name, sd.files, sd.id);
    // Page tokens handed out before the reset are too old now (410); fresh ones start here.
    for (const f of this.files.keys()) this.touch(f);
    this.minChangeToken = this.seq;
  }

  private put(p: Partial<FakeFile> & { id: string; name: string; mimeType: string }): FakeFile {
    const f: FakeFile = {
      parents: [],
      trashed: false,
      appProperties: {},
      canAddChildren: true,
      createdTime: SEED_TIME,
      modifiedTime: SEED_TIME,
      createdByClient: null,
      ...p,
    };
    this.files.set(f.id, f);
    return f;
  }

  private seedFiles(rootId: string, rootName: string, list: GoogleSeedFile[], driveId?: string) {
    const dr = driveId ? { driveId } : {};
    for (const sf of list) {
      const segs = sf.path.split("/");
      const name = segs.pop() as string;
      let parent = rootId;
      let acc = rootName;
      for (const seg of segs) {
        acc += `/${seg}`;
        const id = `testbed-fld-${slug(acc)}`;
        if (!this.files.has(id))
          this.put({ id, name: seg, mimeType: FOLDER, parents: [parent], ...dr });
        parent = id;
      }
      const buf = this.content.get(sf.path) as Buffer;
      this.put({
        id: `testbed-fil-${slug(`${acc}/${name}`)}`,
        name,
        mimeType: "audio/mpeg",
        parents: [parent],
        size: buf.length,
        md5Checksum: createHash("md5").update(buf).digest("hex"),
        content: buf,
        ...dr,
      });
    }
  }

  private touch(id: string): void {
    this.changeLog.push({ seq: ++this.seq, fileId: id });
  }

  // --- control API ---------------------------------------------------------------------------------

  /** Summary for GET /__control/state. Tokens appear masked, secrets not at all. */
  state(): unknown {
    if (!this.enabled) return { enabled: false };
    const now = Date.now();
    const live = [...this.tokens.entries()].filter(([, t]) => this.tokenOk(t, now));
    return {
      enabled: true,
      account: this.account,
      serviceAccount: { email: this.saEmail, privateKeyId: this.saPrivateKeyId },
      oauthClientId: this.config.googleClientId,
      autoConsent: this.config.googleAutoConsent,
      publicBase: this.config.googleBase,
      changeSeq: this.seq,
      sharedDrives: this.sharedDrives,
      files: [...this.files.values()]
        .filter((f) => f.id !== this.myDriveRoot)
        .map((f) => ({
          id: f.id,
          name: f.name,
          mimeType: f.mimeType,
          parents: f.parents,
          size: f.size,
          trashed: f.trashed,
          driveId: f.driveId,
        })),
      tokens: {
        accessTokensIssued: this.tokens.size,
        accessTokensLive: live.length,
        refreshTokens: this.refresh.size,
        refreshTokensRevoked: [...this.refresh.values()].filter((r) => r.revoked).length,
        revokeCalls: this.revokedCount,
        pendingCodes: this.codes.size,
        sample: live.slice(-3).map(([t, i]) => ({ token: mask(t), kind: i.kind, scopes: i.scopes })),
      },
      uploadSessions: this.sessions.size,
      faults: this.faults.map((f) => ({
        match: f.matchSource,
        status: f.status,
        times: f.times,
      })),
      pendingTransportFaults: {
        cutMedia: this.cutMedia.length,
        cutUpload: this.cutUpload.length,
        mediaDelayMs: this.mediaDelayMs,
      },
    };
  }

  /** `/__control/google/<what>` (POST). */
  control(what: string, body: Record<string, unknown>): unknown {
    if (!this.enabled) throw new ControlError(404, "google is not configured in the catalog");
    switch (what) {
      case "fault":
        return this.addFault(body);
      case "file":
        return this.addFileControl(body);
      case "expire-tokens":
        for (const t of this.tokens.values()) t.expired = true;
        return { ok: true };
      case "revoke-grants":
        for (const r of this.refresh.values()) r.revoked = true;
        return { ok: true };
      case "expire-sessions":
        this.sessions.clear();
        return { ok: true };
      case "expire-change-tokens":
        this.minChangeToken = this.seq + 1;
        return { ok: true, note: "fetch a new startPageToken after the next change" };
      case "clear-faults":
        this.faults = [];
        this.cutMedia = [];
        this.cutUpload = [];
        this.mediaDelayMs = 0;
        return { ok: true };
      default:
        throw new ControlError(404, `unknown google control: ${what}`);
    }
  }

  /**
   * Body: `{preset?, status?, reason?, body?, headers?, match?, times?}` or a transport fault
   * `{kind:"cut-media", bytes, times}`, `{kind:"cut-upload", commitBytes, times}`,
   * `{kind:"media-delay", ms}`. Presets: rate_limit, user_rate_limit, expired_token,
   * quota_exceeded, daily_limit, storage_full, download_quota, gone, server_error.
   * `match` is a regex on `METHOD /path` without the `/google` prefix (default: any Drive or
   * upload request). Each fault answers `times` (default 1) requests and is then gone.
   */
  private addFault(b: Record<string, unknown>): unknown {
    const times = typeof b.times === "number" && b.times > 0 ? Math.floor(b.times) : 1;
    if (b.kind === "cut-media") {
      this.cutMedia.push({ bytes: Number(b.bytes ?? 0), times });
      return { ok: true, kind: "cut-media", times };
    }
    if (b.kind === "cut-upload") {
      this.cutUpload.push({ commitBytes: Number(b.commitBytes ?? 0), times });
      return { ok: true, kind: "cut-upload", times };
    }
    if (b.kind === "media-delay") {
      this.mediaDelayMs = Math.max(0, Number(b.ms ?? 0));
      return { ok: true, kind: "media-delay", ms: this.mediaDelayMs };
    }
    const preset = typeof b.preset === "string" ? PRESETS[b.preset] : undefined;
    if (typeof b.preset === "string" && !preset)
      throw new ControlError(400, `unknown preset (have: ${Object.keys(PRESETS).join(", ")})`);
    const status = Number(b.status ?? preset?.status);
    if (!Number.isInteger(status) || status < 100 || status > 599)
      throw new ControlError(400, "need a preset or a status");
    const reason = typeof b.reason === "string" ? b.reason : preset?.reason;
    const matchSource = typeof b.match === "string" ? b.match : "^[A-Z]+ /(drive|upload)/";
    let match: RegExp;
    try {
      match = new RegExp(matchSource);
    } catch {
      throw new ControlError(400, "bad match regex");
    }
    const body =
      b.body ??
      (reason
        ? { error: { code: status, message: reason, errors: [{ reason, domain: "global" }] } }
        : {});
    const headers =
      typeof b.headers === "object" && b.headers ? (b.headers as Record<string, string>) : undefined;
    this.faults.push({ match, matchSource, status, body, headers, times });
    return { ok: true, status, reason, match: matchSource, times };
  }

  private resolveFolder(spec: unknown): FakeFile {
    const s = typeof spec === "string" && spec !== "" && spec !== "root" ? spec : this.rootId;
    const byId = this.files.get(s);
    if (byId) return byId;
    // A path below the seed folder, e.g. "Podcasts/The Fictional Hour".
    let cur = this.files.get(this.rootId) as FakeFile;
    for (const seg of s.split("/").filter(Boolean)) {
      const next = [...this.files.values()].find(
        (f) => f.parents.includes(cur.id) && f.name === seg && f.mimeType === FOLDER && !f.trashed,
      );
      if (!next) throw new ControlError(404, `no such folder: ${s}`);
      cur = next;
    }
    return cur;
  }

  /**
   * Body: `{name, parent?, seconds?, text?, contentBase64?, mimeType?, id?}`. `parent` is a folder id
   * or a path below the seed folder (default: the seed folder). `seconds` makes a tagged MP3.
   */
  private async addFileControl(b: Record<string, unknown>): Promise<unknown> {
    const name = typeof b.name === "string" ? b.name : "";
    if (!name) throw new ControlError(400, "name is required");
    const parent = this.resolveFolder(b.parent);
    let buf: Buffer;
    let mime = typeof b.mimeType === "string" ? b.mimeType : "audio/mpeg";
    if (typeof b.contentBase64 === "string") buf = Buffer.from(b.contentBase64, "base64");
    else if (typeof b.text === "string") {
      buf = Buffer.from(b.text);
      if (typeof b.mimeType !== "string") mime = "text/plain";
    } else
      buf = await makeMp3({
        seconds: typeof b.seconds === "number" ? Math.min(Math.max(b.seconds, 1), 60) : 3,
        tags: { title: name.replace(/\.[^.]+$/, "") },
      });
    const f = this.put({
      id: typeof b.id === "string" && b.id ? b.id : `new${randomBytes(8).toString("hex")}`,
      name,
      mimeType: mime,
      parents: [parent.id],
      size: buf.length,
      md5Checksum: createHash("md5").update(buf).digest("hex"),
      content: buf,
      modifiedTime: new Date().toISOString(),
      createdTime: new Date().toISOString(),
      ...(parent.driveId ? { driveId: parent.driveId } : {}),
    });
    this.touch(f.id);
    return { file: this.project(f), changeSeq: this.seq };
  }

  // --- HTTP ----------------------------------------------------------------------------------------

  /** Handles every `/google/*` request; false when Google is not configured. */
  async handle(
    req: IncomingMessage,
    res: ServerResponse,
    path: string,
    q: URLSearchParams,
  ): Promise<boolean> {
    if (!this.enabled) return false;
    const sub = path.slice("/google".length) || "/";
    const method = req.method ?? "GET";
    const raw = await readRaw(req);
    const send = (status: number, payload: unknown, headers: Record<string, string> = {}) =>
      sendJson(res, status, payload ?? {}, headers);

    const fault = this.faults.find((f) => f.match.test(`${method} ${sub}`));
    if (fault) {
      fault.times -= 1;
      if (fault.times <= 0) this.faults.splice(this.faults.indexOf(fault), 1);
      send(fault.status, fault.body ?? {}, fault.headers);
      return true;
    }
    try {
      if (sub === "/o/oauth2/v2/auth") return this.auth(req, res, method, q, raw), true;
      if (sub === "/token" && method === "POST") return this.token(req, raw, send), true;
      if (sub === "/revoke" && method === "POST") return this.revoke(raw, send), true;
      if (sub.startsWith("/drive/v3/")) return this.drive(method, sub, q, raw, req, res, send), true;
      if (sub === "/upload/drive/v3/files") return this.upload(method, q, raw, req, send), true;
      send(404, { error: { code: 404, errors: [{ reason: "notFound" }] } });
    } catch (e) {
      if (!res.headersSent) send(500, { error: { code: 500, message: String(e) } });
    }
    return true;
  }

  // --- consent page -------------------------------------------------------------------------------

  private page(res: ServerResponse, status: number, title: string, body: string): void {
    const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title><style>body{font:16px system-ui,sans-serif;max-width:30rem;margin:3rem auto;padding:0 1rem;color:#202124}h1{font-size:1.4rem}.tag{background:#fce8e6;color:#c5221f;padding:.1rem .4rem;border-radius:.25rem;font-size:.8rem}ul{padding-left:1.2rem}code{background:#f1f3f4;padding:.05rem .3rem;border-radius:.2rem}button{font:inherit;padding:.5rem 1.2rem;margin-right:.5rem;border-radius:.3rem;border:1px solid #dadce0;cursor:pointer}button[value=allow]{background:#1a73e8;color:#fff;border-color:#1a73e8}</style></head><body>${body}</body></html>`;
    res.writeHead(status, {
      "content-type": "text/html; charset=utf-8",
      "content-length": Buffer.byteLength(html),
      "cache-control": "no-store",
    });
    res.end(html);
  }

  private redirect(res: ServerResponse, url: string): void {
    res.writeHead(302, { location: url, "content-length": 0, "cache-control": "no-store" });
    res.end();
  }

  /** Validate the authorization request. A bad client or redirect_uri is a page, not a redirect. */
  private checkAuth(
    q: URLSearchParams,
  ):
    | { ok: true; redirectUri: URL; scopes: string[]; offline: boolean }
    | { ok: false; page: string }
    | { ok: false; redirect: URL; error: string; description: string } {
    if (q.get("client_id") !== this.config.googleClientId)
      return { ok: false, page: "Error 401: invalid_client. The OAuth client was not found." };
    let redirectUri: URL;
    try {
      redirectUri = new URL(q.get("redirect_uri") ?? "");
      if (!/^https?:$/.test(redirectUri.protocol) || redirectUri.hash) throw new Error("scheme");
    } catch {
      return { ok: false, page: "Error 400: invalid_request. Missing or invalid redirect_uri." };
    }
    const bad = (error: string, description: string) =>
      ({ ok: false, redirect: redirectUri, error, description }) as const;
    if (q.get("response_type") !== "code")
      return bad("unsupported_response_type", "response_type must be code");
    const scopes = (q.get("scope") ?? "").split(/\s+/).filter(Boolean);
    if (scopes.length === 0) return bad("invalid_scope", "scope is required");
    const unknown = scopes.find((s) => !KNOWN_SCOPES.has(s));
    if (unknown) return bad("invalid_scope", `unknown scope ${unknown}`);
    if (!q.get("code_challenge")) return bad("invalid_request", "code_challenge is required");
    if (q.get("code_challenge_method") !== "S256")
      return bad("invalid_request", "code_challenge_method must be S256");
    const access = q.get("access_type");
    if (access !== null && access !== "offline" && access !== "online")
      return bad("invalid_request", "access_type must be offline or online");
    const prompts = (q.get("prompt") ?? "").split(/\s+/).filter(Boolean);
    if (prompts.some((p) => !PROMPTS.has(p))) return bad("invalid_request", "invalid prompt");
    if (prompts.includes("none")) return bad("consent_required", "prompt=none needs prior consent");
    return { ok: true, redirectUri, scopes, offline: access === "offline" };
  }

  private auth(
    req: IncomingMessage,
    res: ServerResponse,
    method: string,
    q: URLSearchParams,
    raw: Buffer,
  ): void {
    if (method !== "GET" && method !== "POST") return sendJson(res, 405, { error: "method" });
    const v = this.checkAuth(q);
    const state = q.get("state");
    const back = (u: URL, params: Record<string, string>) => {
      for (const [k, val] of Object.entries(params)) u.searchParams.set(k, val);
      if (state !== null) u.searchParams.set("state", state);
      return u.toString();
    };
    if (!v.ok) {
      if ("page" in v)
        return this.page(res, 400, "Error", `<h1>Sign-in failed</h1><p>${esc(v.page)}</p>`);
      return this.redirect(
        res,
        back(v.redirect, { error: v.error, error_description: v.description }),
      );
    }
    const decision =
      method === "POST" ? (new URLSearchParams(raw.toString("utf8")).get("decision") ?? "") : "";
    const auto = q.get("auto") === "1" || this.config.googleAutoConsent;
    if (method === "GET" && !auto) {
      const scopeItems = v.scopes
        .map((s) => `<li><code>${esc(s)}</code></li>`)
        .join("");
      // The action is empty on purpose: a POST to the URL the browser already used. The page can be
      // reached through any host and port, so nothing here may be built from a configured base.
      return this.page(
        res,
        200,
        "Sign in (test bed)",
        `<p><span class="tag">SoundBucket test bed, fake Google</span></p>
<h1>${esc(this.config.googleClientId)} wants access to your Google Account</h1>
<p>Signed in as <strong>${esc(this.account.displayName ?? "")}</strong> (${esc(this.account.email)})</p>
<p>This will allow the app to:</p><ul>${scopeItems}</ul>
<form method="post" action=""><button type="submit" name="decision" value="allow">Allow</button><button type="submit" name="decision" value="deny">Deny</button></form>`,
      );
    }
    if (method === "POST" && decision !== "allow" && !auto)
      return this.redirect(res, back(v.redirectUri, { error: "access_denied" }));
    const code = `code-${randomUUID()}`;
    this.codes.set(code, {
      clientId: this.config.googleClientId,
      challenge: q.get("code_challenge") ?? "",
      scopes: v.scopes,
      account: this.account,
      redirectUri: q.get("redirect_uri") ?? "",
      refresh: v.offline,
    });
    this.redirect(res, back(v.redirectUri, { code, scope: v.scopes.join(" ") }));
    void req;
  }

  // --- token endpoint -----------------------------------------------------------------------------

  private tokenOk(t: TokenInfo, now: number): boolean {
    if (t.expired || t.revoked || now >= t.expiresAt) return false;
    if (t.grant && this.refresh.get(t.grant)?.revoked) return false;
    return true;
  }

  private issue(info: Omit<TokenInfo, "expired" | "expiresAt" | "revoked">): string {
    const t = `ya29.fake-${randomBytes(12).toString("hex")}`;
    this.tokens.set(t, { ...info, expired: false, revoked: false, expiresAt: Date.now() + 3600_000 });
    return t;
  }

  private token(
    req: IncomingMessage,
    raw: Buffer,
    send: (s: number, b: unknown) => void,
  ): void {
    const p = new URLSearchParams(raw.toString("utf8"));
    const grant = p.get("grant_type");
    if (grant === "urn:ietf:params:oauth:grant-type:jwt-bearer")
      return this.jwt(req, p.get("assertion") ?? "", send);
    let clientId = p.get("client_id") ?? "";
    let secret = p.get("client_secret") ?? "";
    const basic = /^Basic (.+)$/.exec(req.headers.authorization ?? "")?.[1];
    if (basic && !clientId) {
      const [id, ...rest] = Buffer.from(basic, "base64").toString("utf8").split(":");
      clientId = decodeURIComponent(id ?? "");
      secret = decodeURIComponent(rest.join(":"));
    }
    if (clientId !== this.config.googleClientId || secret !== this.config.googleClientSecret)
      return send(401, { error: "invalid_client", error_description: "The OAuth client was not found." });
    if (grant === "authorization_code") {
      const code = p.get("code") ?? "";
      const c = this.codes.get(code);
      this.codes.delete(code);
      const verifier = p.get("code_verifier") ?? "";
      const ok =
        c &&
        c.clientId === clientId &&
        c.redirectUri === p.get("redirect_uri") &&
        createHash("sha256").update(verifier).digest("base64url") === c.challenge;
      if (!c || !ok) return send(400, { error: "invalid_grant", error_description: "Bad Request" });
      const out: Record<string, unknown> = {};
      let rt: string | null = null;
      if (c.refresh) {
        rt = `1//fake-refresh-${randomBytes(12).toString("hex")}`;
        this.refresh.set(rt, { clientId, scopes: c.scopes, account: c.account, revoked: false });
        out.refresh_token = rt;
      }
      const access = this.issue({
        kind: "oauth",
        clientId,
        scopes: c.scopes,
        account: c.account,
        grant: rt,
      });
      return send(200, {
        access_token: access,
        expires_in: 3600,
        token_type: "Bearer",
        scope: c.scopes.join(" "),
        ...out,
      });
    }
    if (grant === "refresh_token") {
      const rtok = p.get("refresh_token") ?? "";
      const r = this.refresh.get(rtok);
      if (!r || r.revoked || r.clientId !== clientId) {
        return send(400, {
          error: "invalid_grant",
          error_description: "Token has been expired or revoked.",
        });
      }
      const access = this.issue({
        kind: "oauth",
        clientId,
        scopes: r.scopes,
        account: r.account,
        grant: rtok,
      });
      return send(200, {
        access_token: access,
        expires_in: 3600,
        token_type: "Bearer",
        scope: r.scopes.join(" "),
      });
    }
    send(400, { error: "unsupported_grant_type" });
  }

  private jwt(req: IncomingMessage, assertion: string, send: (s: number, b: unknown) => void): void {
    const [h, c, s] = assertion.split(".");
    if (!h || !c || !s) return send(400, { error: "invalid_grant", error_description: "Bad JWT" });
    let claims: { iss?: string; scope?: string; aud?: string; iat?: number; exp?: number };
    try {
      claims = JSON.parse(Buffer.from(c, "base64url").toString("utf8"));
    } catch {
      return send(400, { error: "invalid_grant", error_description: "Bad JWT" });
    }
    if (claims.iss !== this.saEmail || !this.saPublicKey)
      return send(400, { error: "invalid_grant", error_description: "Invalid issuer" });
    const valid = createVerify("RSA-SHA256")
      .update(`${h}.${c}`)
      .verify(this.saPublicKey, Buffer.from(s, "base64url"));
    // The audience is the token URL the server was configured with. That is the public base, or the
    // address the request actually arrived on, so accept both.
    const host = req.headers.host ?? "";
    const audOk =
      claims.aud === `${this.config.googleBase}/token` ||
      claims.aud === `http://${host}/google/token` ||
      claims.aud === `https://${host}/google/token`;
    const now = Date.now() / 1000;
    const timesOk =
      typeof claims.iat === "number" &&
      typeof claims.exp === "number" &&
      claims.exp - claims.iat <= 3600 &&
      claims.exp > now - 60 &&
      claims.iat < now + 300;
    if (!valid || !audOk || !timesOk || !claims.scope)
      return send(400, { error: "invalid_grant", error_description: "Invalid JWT Signature." });
    const access = this.issue({
      kind: "sa",
      clientId: null,
      scopes: claims.scope.split(/\s+/).filter(Boolean),
      account: { email: this.saEmail, permissionId: `sa-${this.saEmail}` },
      grant: null,
    });
    send(200, { access_token: access, expires_in: 3600, token_type: "Bearer" });
  }

  private revoke(raw: Buffer, send: (s: number, b: unknown) => void): void {
    const tok = new URLSearchParams(raw.toString("utf8")).get("token") ?? "";
    const r = this.refresh.get(tok);
    const a = this.tokens.get(tok);
    if (!r && !a) return send(400, { error: "invalid_token", error_description: "Token expired or revoked" });
    this.revokedCount++;
    if (r) r.revoked = true;
    if (a) {
      a.revoked = true;
      if (a.grant) {
        const g = this.refresh.get(a.grant);
        if (g) g.revoked = true;
      }
    }
    send(200, {});
  }

  // --- resumable uploads --------------------------------------------------------------------------

  private bearer(req: IncomingMessage): TokenInfo | undefined {
    const auth = /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1];
    const t = auth ? this.tokens.get(auth) : undefined;
    return t && this.tokenOk(t, Date.now()) ? t : undefined;
  }

  private upload(
    method: string,
    q: URLSearchParams,
    raw: Buffer,
    req: IncomingMessage,
    send: (s: number, b: unknown, h?: Record<string, string>) => void,
  ): void {
    const err = (status: number, reason: string) =>
      send(status, { error: { code: status, message: reason, errors: [{ reason }] } });
    const t = this.bearer(req);
    if (!t) return err(401, "authError");
    const fields = q.get("fields") ?? "";
    if (method === "POST" && q.get("uploadType") === "resumable") {
      if (t.scopes.length === 1 && t.scopes[0]?.endsWith("/drive.readonly"))
        return err(403, "insufficientFilePermissions");
      let m: { name?: string; parents?: string[]; mimeType?: string; appProperties?: Record<string, string> };
      try {
        m = JSON.parse(raw.toString("utf8") || "{}");
      } catch {
        return err(400, "invalid");
      }
      const parent = this.resolveId(m.parents?.[0] ?? "root");
      if (!parent || (!this.visible(parent, t) && parent.id !== this.myDriveRoot))
        return err(404, "notFound");
      if (t.kind === "sa" && !parent.driveId) return err(403, "storageQuotaExceeded");
      const id = randomBytes(10).toString("hex");
      this.sessions.set(id, {
        name: m.name ?? "Untitled",
        parent: parent.id,
        mimeType: m.mimeType ?? "application/octet-stream",
        appProperties: m.appProperties ?? {},
        total: Number(req.headers["x-upload-content-length"] ?? 0),
        received: Buffer.alloc(0),
        clientId: t.clientId,
        fields,
      });
      return send(
        200,
        {},
        { location: `${this.config.googleBase}/upload/drive/v3/files?uploadType=resumable&upload_id=${id}` },
      );
    }
    if (method === "PUT") {
      const s = this.sessions.get(q.get("upload_id") ?? "");
      if (!s) return err(404, "notFound");
      const range = /^bytes (?:(\d+)-(\d+)|\*)\/(\d+)$/.exec(String(req.headers["content-range"] ?? ""));
      if (!range) return err(400, "invalid");
      const resource = () =>
        this.pick(this.project(this.files.get(s.fileId as string) as FakeFile), fields || s.fields);
      const status = () =>
        s.fileId
          ? send(200, resource())
          : send(308, undefined, s.received.length > 0 ? { range: `bytes=0-${s.received.length - 1}` } : {});
      if (range[1] === undefined) return status();
      const a = Number(range[1]);
      if (a !== s.received.length || raw.length !== Number(range[2]) - a + 1) return status();
      const final = Number(range[2]) + 1 >= s.total;
      const cut = this.cutUpload[0];
      if (cut && cut.times > 0) {
        cut.times--;
        if (cut.times === 0) this.cutUpload.shift();
        const keep = Math.floor(cut.commitBytes / BLOCK) * BLOCK;
        s.received = Buffer.concat([s.received, raw.subarray(0, keep)]);
        req.socket.destroy();
        return;
      }
      // Google commits whole 256 KiB blocks of a non-final chunk.
      const take = final ? raw.length : Math.floor(raw.length / BLOCK) * BLOCK;
      s.received = Buffer.concat([s.received, raw.subarray(0, take)]);
      if (!final || s.received.length < s.total) return status();
      const parent = this.files.get(s.parent);
      const f = this.put({
        id: `new${randomBytes(8).toString("hex")}`,
        name: s.name,
        mimeType: s.mimeType,
        parents: [s.parent],
        appProperties: s.appProperties,
        createdByClient: s.clientId,
        createdTime: new Date().toISOString(),
        modifiedTime: new Date().toISOString(),
        ...(parent?.driveId ? { driveId: parent.driveId } : {}),
        size: s.received.length,
        md5Checksum: createHash("md5").update(s.received).digest("hex"),
        content: s.received,
      });
      s.fileId = f.id;
      this.touch(f.id);
      return send(200, resource());
    }
    err(404, "notFound");
  }

  // --- Drive --------------------------------------------------------------------------------------

  private resolveId(id: string): FakeFile | undefined {
    return this.files.get(id === "root" ? this.myDriveRoot : id);
  }

  private visible(f: FakeFile, t: TokenInfo): boolean {
    if (t.scopes.every((s) => s.endsWith("/drive.file"))) return f.createdByClient === t.clientId;
    return true;
  }

  private project(f: FakeFile): Record<string, unknown> {
    return {
      id: f.id,
      name: f.name,
      mimeType: f.mimeType,
      size: f.size === undefined ? undefined : String(f.size),
      md5Checksum: f.md5Checksum,
      modifiedTime: f.modifiedTime,
      createdTime: f.createdTime,
      trashed: f.trashed,
      parents: f.parents,
      driveId: f.driveId,
      appProperties: f.appProperties,
      capabilities: { canAddChildren: f.canAddChildren, canEdit: f.canAddChildren },
    };
  }

  private drive(
    method: string,
    sub: string,
    q: URLSearchParams,
    raw: Buffer,
    req: IncomingMessage,
    res: ServerResponse,
    send: (s: number, b: unknown, h?: Record<string, string>) => void,
  ): void {
    const err = (status: number, reason: string) =>
      send(status, { error: { code: status, message: reason, errors: [{ reason, domain: "global" }] } });
    const t = this.bearer(req);
    if (!t) return err(401, "authError");
    const path = sub.slice("/drive/v3".length);
    const fields = q.get("fields") ?? "";
    const body = raw.toString("utf8");

    if (path === "/about" && method === "GET") {
      return send(200, {
        user: {
          emailAddress: t.account.email,
          permissionId: t.account.permissionId,
          displayName: t.account.displayName,
        },
        storageQuota: { limit: "16106127360", usage: "1024" },
      });
    }
    if (path === "/changes/startPageToken") {
      return send(200, { startPageToken: String(this.seq) });
    }
    if (path === "/changes") {
      const rawTok = q.get("pageToken") ?? "";
      if (!/^\d+$/.test(rawTok)) return err(400, "invalid");
      const from = Number(rawTok);
      if (from < this.minChangeToken) return err(410, "gone");
      const driveId = q.get("driveId");
      const latest = new Map<string, number>();
      for (const c of this.changeLog) {
        if (c.seq <= from) continue;
        if (driveId && this.files.get(c.fileId)?.driveId !== driveId) continue;
        if (c.fileId === this.myDriveRoot || c.fileId === this.rootIdOfDrive(c.fileId)) continue;
        latest.set(c.fileId, c.seq);
      }
      const all = [...latest.entries()].sort((a, b) => a[1] - b[1]);
      const size = Number(q.get("pageSize") ?? 100);
      const page = all.slice(0, size);
      const more = all.length > size;
      const m = fields.replace(/^.*?changes\((.*)\)$/, "$1");
      const changes = page.map(([id]) => {
        const f = this.files.get(id);
        if (!f || this.removedIds.has(id)) return { removed: true, fileId: id };
        const fileMask = /file\((.*)\)/.exec(m)?.[1] ?? "";
        return { removed: false, fileId: id, file: this.pick(this.project(f), fileMask) };
      });
      const lastSeq = page.length > 0 ? (page[page.length - 1] as [string, number])[1] : from;
      return send(200, {
        changes,
        ...(more ? { nextPageToken: String(lastSeq) } : { newStartPageToken: String(this.seq) }),
      });
    }
    if (path === "/drives" && method === "GET") {
      const size = Number(q.get("pageSize") ?? 100);
      const off = Number(q.get("pageToken") ?? 0);
      const page = this.sharedDrives.slice(off, off + size);
      return send(200, {
        drives: page,
        ...(off + size < this.sharedDrives.length ? { nextPageToken: String(off + size) } : {}),
      });
    }

    if (path === "/files" && method === "GET") {
      let query: string;
      try {
        query = (q.get("q") ?? "").replace(/^'root' in parents/, `'${this.myDriveRoot}' in parents`);
        const driveId = q.get("corpora") === "drive" ? q.get("driveId") : null;
        const matched = [...this.files.values()]
          .filter(
            (f) =>
              f.id !== this.myDriveRoot &&
              !this.sharedDrives.some((d) => d.id === f.id) &&
              this.visible(f, t) &&
              (!driveId || f.driveId === driveId),
          )
          .filter((f) => matches(f, query));
        const size = Number(q.get("pageSize") ?? 100);
        const off = Number(q.get("pageToken") ?? 0);
        const page = matched.slice(off, off + size);
        return send(200, {
          files: page.map((f) => this.pick(this.project(f), fields.replace(/^.*?files\((.*)\)$/, "$1"))),
          ...(off + size < matched.length ? { nextPageToken: String(off + size) } : {}),
        });
      } catch (e) {
        return err(400, `invalidQuery: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    if (path === "/files" && method === "POST") {
      if (t.scopes.length === 1 && t.scopes[0]?.endsWith("/drive.readonly"))
        return err(403, "insufficientFilePermissions");
      let m: Partial<FakeFile>;
      try {
        m = JSON.parse(body || "{}");
      } catch {
        return err(400, "invalid");
      }
      const parent = this.resolveId((m.parents ?? ["root"])[0] ?? "root");
      if (!parent || (!this.visible(parent, t) && parent.id !== this.myDriveRoot))
        return err(404, "notFound");
      if (t.kind === "sa" && !parent.driveId) return err(403, "storageQuotaExceeded");
      const now = new Date().toISOString();
      const f = this.put({
        id: `new${randomBytes(8).toString("hex")}`,
        name: m.name ?? "Untitled",
        mimeType: m.mimeType ?? "application/octet-stream",
        parents: [parent.id],
        appProperties: m.appProperties ?? {},
        createdByClient: t.clientId,
        createdTime: now,
        modifiedTime: now,
        ...(parent.driveId ? { driveId: parent.driveId } : {}),
      });
      this.touch(f.id);
      return send(200, this.pick(this.project(f), fields));
    }
    const one = /^\/files\/([^/]+)$/.exec(path);
    if (one) {
      const f = this.resolveId(decodeURIComponent(one[1] as string));
      if (!f || (!this.visible(f, t) && f.id !== this.myDriveRoot)) return err(404, "notFound");
      if (method === "GET" || method === "HEAD") {
        if (q.get("alt") === "media") return this.media(f, req, res);
        return send(200, this.pick(this.project(f), fields));
      }
      if (method === "PATCH") {
        if (t.scopes.length === 1 && t.scopes[0]?.endsWith("/drive.readonly"))
          return err(403, "insufficientFilePermissions");
        let m: { name?: string; trashed?: boolean; appProperties?: Record<string, string> };
        try {
          m = JSON.parse(body || "{}");
        } catch {
          return err(400, "invalid");
        }
        if (m.name !== undefined) f.name = m.name;
        if (m.trashed !== undefined) f.trashed = m.trashed;
        if (m.appProperties) f.appProperties = { ...f.appProperties, ...m.appProperties };
        const add = q.get("addParents");
        const rem = q.get("removeParents");
        if (rem) f.parents = f.parents.filter((p) => !rem.split(",").includes(p));
        if (add) f.parents.push(...add.split(","));
        f.modifiedTime = new Date().toISOString();
        this.touch(f.id);
        return send(200, this.pick(this.project(f), fields));
      }
    }
    err(404, "notFound");
  }

  private rootIdOfDrive(id: string): string | null {
    return this.sharedDrives.some((d) => d.id === id) ? id : null;
  }

  private media(f: FakeFile, req: IncomingMessage, res: ServerResponse): void {
    const content = f.content ?? Buffer.alloc(0);
    const r = parseRange(req.headers.range, content.length);
    const type = f.mimeType;
    const base = { "accept-ranges": "bytes" };
    const finish = () => {
      const cut = this.cutMedia[0];
      if (cut && cut.times > 0 && req.method !== "HEAD") {
        cut.times--;
        if (cut.times === 0) this.cutMedia.shift();
        const part = r.kind === "partial" ? content.subarray(r.start, r.end + 1) : content;
        res.writeHead(r.kind === "partial" ? 206 : 200, {
          "content-type": type,
          "content-length": part.length,
          ...base,
          ...(r.kind === "partial"
            ? { "content-range": `bytes ${r.start}-${r.end}/${content.length}` }
            : {}),
        });
        res.write(part.subarray(0, cut.bytes), () => req.socket.destroy());
        return;
      }
      if (r.kind === "invalid") {
        res.writeHead(416, { ...base, "content-range": `bytes */${content.length}`, "content-length": 0 });
        return void res.end();
      }
      if (r.kind === "partial") {
        const part = content.subarray(r.start, r.end + 1);
        return sendBuffer(req, res, 206, part, type, {
          ...base,
          "content-range": `bytes ${r.start}-${r.end}/${content.length}`,
        });
      }
      sendBuffer(req, res, 200, content, type, base);
    };
    if (this.mediaDelayMs > 0) setTimeout(finish, this.mediaDelayMs);
    else finish();
  }

  /** Field projection for `a,b(c,d)`; an empty mask returns the default (id, name, mimeType). */
  private pick(obj: Record<string, unknown>, fieldMask: string): Record<string, unknown> {
    return pick(obj, fieldMask);
  }
}

function unq(s: string): string {
  return s.replace(/\\(['\\])/g, "$1");
}

/** The `q` subset the server uses: parents, trashed, name, mimeType, sharedWithMe, appProperties has. */
export function matches(f: FakeFile, q: string): boolean {
  let rest = q;
  const ap = /appProperties has \{ key='((?:\\.|[^'])*)' and value='((?:\\.|[^'])*)' \}/.exec(rest);
  if (ap) {
    if (f.appProperties[unq(ap[1] as string)] !== unq(ap[2] as string)) return false;
    rest = rest.replace(ap[0], "true");
  }
  for (const clause of rest.split(/ and /)) {
    const c = clause.trim();
    if (c === "true" || c === "") continue;
    if (c === "sharedWithMe") {
      if (f.sharedWithMe !== true) return false;
      continue;
    }
    const parents = /^'((?:\\.|[^'])*)' in parents$/.exec(c);
    const trashed = /^trashed ?= ?(true|false)$/.exec(c);
    const mime = /^mimeType ?= ?'((?:\\.|[^'])*)'$/.exec(c);
    const name = /^name ?= ?'((?:\\.|[^'])*)'$/.exec(c);
    if (parents) {
      if (!f.parents.includes(unq(parents[1] as string))) return false;
    } else if (trashed) {
      if (f.trashed !== (trashed[1] === "true")) return false;
    } else if (mime) {
      if (f.mimeType !== unq(mime[1] as string)) return false;
    } else if (name) {
      if (f.name !== unq(name[1] as string)) return false;
    } else {
      throw new Error(`unsupported query clause: ${c}`);
    }
  }
  return true;
}

export function pick(obj: Record<string, unknown>, fieldMask: string): Record<string, unknown> {
  if (!fieldMask) return { id: obj.id, name: obj.name, mimeType: obj.mimeType };
  const parts: string[] = [];
  let depth = 0;
  let cur = "";
  for (const ch of fieldMask) {
    if (ch === "(") depth++;
    if (ch === ")") depth--;
    if (ch === "," && depth === 0) {
      parts.push(cur);
      cur = "";
    } else cur += ch;
  }
  parts.push(cur);
  const out: Record<string, unknown> = {};
  for (const p of parts) {
    const m = /^(\w+)(?:\((.*)\))?$/.exec(p.trim());
    if (!m) continue;
    const key = m[1] as string;
    const v = obj[key];
    if (v === undefined) continue;
    out[key] =
      m[2] && typeof v === "object" && v !== null && !Array.isArray(v)
        ? pick(v as Record<string, unknown>, m[2])
        : v;
  }
  return out;
}
