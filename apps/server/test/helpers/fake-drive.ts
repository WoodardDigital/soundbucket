/**
 * A fake Google (OAuth token endpoint plus Drive v3) on an ephemeral loopback port. Tests inject
 * `fake.endpoints` into the Google client; nothing here, and no test, talks to a real Google host.
 * Models only what each batch needs: this first version covers OAuth (PKCE verified, RS256 JWT
 * verified, scope echo that can be narrowed, `invalid_grant` on demand), revoke, about, files
 * get/list/create/update, changes.getStartPageToken/list and fault injection.
 */
import {
  createHash,
  createPublicKey,
  createVerify,
  generateKeyPairSync,
  randomBytes,
  randomUUID,
} from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { GoogleEndpoints } from "../../src/google/endpoints.js";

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
  /** Matches the `sharedWithMe` query term (a folder another user shared with this account). */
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
}

export interface Fault {
  /** Matches `METHOD path` (without the query). */
  match: RegExp;
  status: number;
  body?: unknown;
  headers?: Record<string, string>;
  /** How many requests it applies to (default 1). */
  times?: number;
}

export interface LoggedRequest {
  method: string;
  path: string;
  query: URLSearchParams;
  authorization: string | undefined;
  userAgent: string | undefined;
  range?: string | undefined;
  body: string;
}

const FOLDER = "application/vnd.google-apps.folder";

export class FakeDrive {
  readonly files = new Map<string, FakeFile>();
  readonly requests: LoggedRequest[] = [];
  /** Shared drives `drives.list` returns. */
  readonly sharedDrives: { id: string; name: string }[] = [];
  account: FakeAccount = { email: "listener@example.test", permissionId: "perm-1" };
  /** The id the alias `root` resolves to. */
  readonly myDriveRoot: string;
  readonly faults: Fault[] = [];
  /** Monotonic change counter; page tokens are its values. */
  seq = 0;
  private readonly changeLog: { seq: number; fileId: string }[] = [];
  private readonly removedIds = new Set<string>();
  private minChangeToken = 0;
  /**
   * Media faults: the next `times` media responses are cut after `bytes` bytes (connection reset
   * mid-stream). Set `bytes` to 0 for a reset before any byte.
   */
  readonly cutMedia: { bytes: number; times: number }[] = [];
  /** Hold every media response this long (ms), to keep streams open in limiter tests. */
  mediaDelayMs = 0;

  private server: Server;
  private port = 0;
  private readonly clients = new Map<string, string>(); // client id -> secret
  private readonly codes = new Map<
    string,
    {
      clientId: string;
      challenge: string;
      scopes: string[];
      grantedScopes: string[];
      account: FakeAccount;
      redirectUri: string;
      noRefresh: boolean;
    }
  >();
  private readonly refresh = new Map<
    string,
    { clientId: string; scopes: string[]; account: FakeAccount; revoked: boolean }
  >();
  private readonly tokens = new Map<string, TokenInfo>();
  private readonly serviceAccounts = new Map<string, string>(); // email -> public key pem
  readonly revoked: string[] = [];
  /** Every access token and refresh token issued, so sentinel sweeps can look for them. */
  readonly issuedSecrets: string[] = [];

  constructor() {
    this.myDriveRoot = `root-${randomBytes(6).toString("hex")}`;
    this.files.set(
      this.myDriveRoot,
      this.make({ id: this.myDriveRoot, name: "My Drive", mimeType: FOLDER }),
    );
    this.server = createServer((req, res) => void this.handle(req, res));
  }

  async start(): Promise<this> {
    await new Promise<void>((r) => this.server.listen(0, "127.0.0.1", r));
    this.port = (this.server.address() as AddressInfo).port;
    return this;
  }

  async stop(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise<void>((r) => this.server.close(() => r()));
  }

  get endpoints(): GoogleEndpoints {
    const base = `http://127.0.0.1:${this.port}`;
    return {
      authUrl: `${base}/auth`,
      tokenUrl: `${base}/token`,
      revokeUrl: `${base}/revoke`,
      driveApi: `${base}/drive/v3`,
      driveUpload: `${base}/upload/drive/v3`,
      hosts: ["127.0.0.1"],
      redirectHostSuffixes: [],
      loopbackPort: this.port,
    };
  }

  // --- seeding ----------------------------------------------------------------------------------

  private make(p: Partial<FakeFile> & { id: string; name: string; mimeType: string }): FakeFile {
    const now = new Date().toISOString();
    return {
      parents: [],
      trashed: false,
      appProperties: {},
      canAddChildren: true,
      createdTime: now,
      modifiedTime: now,
      createdByClient: null,
      ...p,
    };
  }

  addFolder(name: string, o: Partial<FakeFile> = {}): FakeFile {
    const f = this.make({
      id: `fld${randomBytes(8).toString("hex")}`,
      name,
      mimeType: FOLDER,
      parents: [this.myDriveRoot],
      ...o,
    });
    this.files.set(f.id, f);
    this.touch(f.id);
    return f;
  }

  addFile(name: string, content: Buffer | string, o: Partial<FakeFile> = {}): FakeFile {
    const buf = Buffer.from(content);
    const f = this.make({
      id: `fil${randomBytes(8).toString("hex")}`,
      name,
      mimeType: "audio/mpeg",
      size: buf.length,
      md5Checksum: createHash("md5").update(buf).digest("hex"),
      content: buf,
      parents: [this.myDriveRoot],
      ...o,
    });
    this.files.set(f.id, f);
    this.touch(f.id);
    return f;
  }

  registerClient(clientId: string, secret: string): void {
    this.clients.set(clientId, secret);
  }

  /** A service account the fake will accept; returns the key file contents a user would upload. */
  registerServiceAccount(email = "sb-reader@proj-123.iam.gserviceaccount.com") {
    const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    this.serviceAccounts.set(email, publicKey.export({ type: "spki", format: "pem" }) as string);
    return {
      email,
      key: {
        type: "service_account",
        project_id: "proj-123",
        private_key_id: "abc123",
        private_key: privateKey.export({ type: "pkcs8", format: "pem" }) as string,
        client_email: email,
        client_id: "1234567890",
        // Never contacted: the server must ignore it.
        token_uri: "https://evil.example.test/token",
      },
    };
  }

  /** The user's browser at Google's consent page, then back at our callback URL. */
  consent(
    authUrl: string,
    o: {
      deny?: boolean;
      grantScopes?: string[];
      noRefresh?: boolean;
      account?: FakeAccount;
      overrideState?: string;
    } = {},
  ): { code: string | null; state: string; callbackQuery: string } {
    const u = new URL(authUrl);
    const q = u.searchParams;
    const clientId = q.get("client_id") ?? "";
    if (!this.clients.has(clientId)) throw new Error("fake: unknown client id");
    const state = o.overrideState ?? q.get("state") ?? "";
    if (o.deny) {
      return {
        code: null,
        state,
        callbackQuery: `error=access_denied&state=${encodeURIComponent(state)}`,
      };
    }
    const scopes = (q.get("scope") ?? "").split(" ").filter(Boolean);
    const code = `code-${randomUUID()}`;
    this.codes.set(code, {
      clientId,
      challenge: q.get("code_challenge") ?? "",
      scopes,
      grantedScopes: o.grantScopes ?? scopes,
      account: o.account ?? this.account,
      redirectUri: q.get("redirect_uri") ?? "",
      noRefresh: o.noRefresh === true,
    });
    return {
      code,
      state,
      callbackQuery: `code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`,
    };
  }

  /** Google side revocation (user removed the app, or a Testing-mode expiry). */
  revokeAllRefreshTokens(): void {
    for (const r of this.refresh.values()) r.revoked = true;
  }

  expireAccessTokens(): void {
    for (const t of this.tokens.values()) t.expired = true;
  }

  // --- changes feed and edits (what a user does in the Drive website) -------------------------------

  /** Record that a file changed; the feed reports it to every token older than this. */
  touch(id: string): void {
    this.changeLog.push({ seq: ++this.seq, fileId: id });
  }

  rename(id: string, name: string): void {
    this.must(id).name = name;
    this.touch(id);
  }

  /** Move to another parent (replaces all parents). */
  move(id: string, parentId: string): void {
    this.must(id).parents = [parentId];
    this.touch(id);
  }

  trash(id: string): void {
    this.must(id).trashed = true;
    this.touch(id);
  }

  restore(id: string): void {
    this.must(id).trashed = false;
    this.touch(id);
  }

  /** Permanently delete: the feed says `removed`. */
  remove(id: string): void {
    this.removedIds.add(id);
    this.touch(id);
  }

  /** Replace a file's bytes (new md5 and size). */
  setContent(id: string, content: Buffer | string): void {
    const f = this.must(id);
    const buf = Buffer.from(content);
    f.content = buf;
    f.size = buf.length;
    f.md5Checksum = createHash("md5").update(buf).digest("hex");
    f.modifiedTime = new Date().toISOString();
    this.touch(id);
  }

  /** Every page token handed out so far is now too old (410), as after Google's retention window. */
  expireChangeTokens(): void {
    this.minChangeToken = this.seq + 1;
  }

  private must(id: string): FakeFile {
    const f = this.files.get(id);
    if (!f) throw new Error(`fake: no file ${id}`);
    return f;
  }

  /** Media requests (`alt=media`) seen so far. */
  mediaRequests(): LoggedRequest[] {
    return this.requests.filter((r) => r.query.get("alt") === "media");
  }

  count(method: string, pathPattern: RegExp): number {
    return this.requests.filter((r) => r.method === method && pathPattern.test(r.path)).length;
  }

  // --- HTTP -------------------------------------------------------------------------------------

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<unknown> {
    const url = new URL(req.url ?? "/", "http://fake");
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const rawBody = Buffer.concat(chunks);
    const body = rawBody.toString("utf8");
    const method = req.method ?? "GET";
    this.requests.push({
      method,
      path: url.pathname,
      query: url.searchParams,
      authorization: req.headers.authorization,
      userAgent: req.headers["user-agent"],
      range: req.headers.range,
      body,
    });
    const send = (status: number, payload: unknown, headers: Record<string, string> = {}) => {
      res.writeHead(status, { "content-type": "application/json", ...headers });
      res.end(payload === undefined ? "" : JSON.stringify(payload));
    };
    const fault = this.faults.find((f) => f.match.test(`${method} ${url.pathname}`));
    if (fault) {
      fault.times = (fault.times ?? 1) - 1;
      if (fault.times <= 0) this.faults.splice(this.faults.indexOf(fault), 1);
      send(fault.status, fault.body ?? {}, fault.headers);
      return;
    }
    try {
      if (url.pathname === "/token" && method === "POST")
        return this.token(new URLSearchParams(body), send);
      if (url.pathname === "/revoke" && method === "POST") {
        this.revoked.push(new URLSearchParams(body).get("token") ?? "");
        for (const [rt, r] of this.refresh)
          if (rt === new URLSearchParams(body).get("token")) r.revoked = true;
        return send(200, {});
      }
      if (url.pathname.startsWith("/drive/v3/"))
        return this.drive(method, url, body, req, res, send);
      if (url.pathname === "/upload/drive/v3/files")
        return this.upload(method, url, body, rawBody, req, send);
      send(404, { error: { code: 404, errors: [{ reason: "notFound" }] } });
    } catch (e) {
      send(500, { error: { code: 500, message: String(e) } });
    }
  }

  private issue(info: Omit<TokenInfo, "expired">): string {
    const t = `ya29.fake-${randomBytes(12).toString("hex")}`;
    this.tokens.set(t, { ...info, expired: false });
    this.issuedSecrets.push(t);
    return t;
  }

  private token(p: URLSearchParams, send: (s: number, b: unknown) => void): unknown {
    const grant = p.get("grant_type");
    if (grant === "urn:ietf:params:oauth:grant-type:jwt-bearer")
      return this.jwt(p.get("assertion") ?? "", send);
    const clientId = p.get("client_id") ?? "";
    if (
      this.clients.get(clientId) === undefined ||
      this.clients.get(clientId) !== p.get("client_secret")
    ) {
      return send(401, { error: "invalid_client" });
    }
    if (grant === "authorization_code") {
      const c = this.codes.get(p.get("code") ?? "");
      this.codes.delete(p.get("code") ?? "");
      const verifier = p.get("code_verifier") ?? "";
      const ok =
        c &&
        c.clientId === clientId &&
        c.redirectUri === p.get("redirect_uri") &&
        createHash("sha256").update(verifier).digest("base64url") === c.challenge;
      if (!c || !ok) return send(400, { error: "invalid_grant", error_description: "Bad code" });
      const access = this.issue({
        kind: "oauth",
        clientId,
        scopes: c.grantedScopes,
        account: c.account,
      });
      const out: Record<string, unknown> = {
        access_token: access,
        expires_in: 3600,
        token_type: "Bearer",
        scope: c.grantedScopes.join(" "),
      };
      if (!c.noRefresh) {
        const rt = `1//fake-refresh-${randomBytes(12).toString("hex")}`;
        this.refresh.set(rt, {
          clientId,
          scopes: c.grantedScopes,
          account: c.account,
          revoked: false,
        });
        this.issuedSecrets.push(rt);
        out.refresh_token = rt;
      }
      return send(200, out);
    }
    if (grant === "refresh_token") {
      const r = this.refresh.get(p.get("refresh_token") ?? "");
      if (!r || r.revoked || r.clientId !== clientId) {
        return send(400, {
          error: "invalid_grant",
          error_description: "Token has been expired or revoked.",
        });
      }
      const access = this.issue({ kind: "oauth", clientId, scopes: r.scopes, account: r.account });
      return send(200, {
        access_token: access,
        expires_in: 3600,
        token_type: "Bearer",
        scope: r.scopes.join(" "),
      });
    }
    send(400, { error: "unsupported_grant_type" });
  }

  private jwt(assertion: string, send: (s: number, b: unknown) => void): unknown {
    const [h, c, s] = assertion.split(".");
    if (!h || !c || !s) return send(400, { error: "invalid_grant" });
    const claims = JSON.parse(Buffer.from(c, "base64url").toString("utf8")) as {
      iss: string;
      scope: string;
      aud: string;
      iat: number;
      exp: number;
    };
    const pem = this.serviceAccounts.get(claims.iss);
    if (!pem) return send(400, { error: "invalid_grant", error_description: "Invalid issuer" });
    const valid = createVerify("RSA-SHA256")
      .update(`${h}.${c}`)
      .verify(createPublicKey(pem), Buffer.from(s, "base64url"));
    if (!valid || claims.aud !== this.endpoints.tokenUrl || claims.exp - claims.iat > 3600) {
      return send(400, { error: "invalid_grant", error_description: "Invalid JWT Signature." });
    }
    const access = this.issue({
      kind: "sa",
      clientId: null,
      scopes: claims.scope.split(" "),
      account: { email: claims.iss, permissionId: `sa-${claims.iss}` },
    });
    send(200, { access_token: access, expires_in: 3600, token_type: "Bearer" });
  }

  // --- resumable uploads ------------------------------------------------------------------------

  /** Open resumable sessions by `upload_id`. */
  readonly sessions = new Map<
    string,
    {
      name: string;
      parent: string;
      mimeType: string;
      appProperties: Record<string, string>;
      total: number;
      received: Buffer;
      clientId: string | null;
      fileId?: string;
    }
  >();
  /** Bytes sent to the upload endpoint, including ones Drive did not commit (a re-send counts again). */
  uploadedBytes = 0;
  /**
   * Next chunk PUTs commit only `commitBytes` (rounded down to 256 KiB) and then reset the connection
   * without answering, as a network failure mid-chunk would.
   */
  readonly cutUpload: { commitBytes: number; times: number }[] = [];
  /** Make every session answer 404 (an expired session URI). */
  expireSessions(): void {
    this.sessions.clear();
  }

  private upload(
    method: string,
    url: URL,
    body: string,
    raw: Buffer,
    req: IncomingMessage,
    send: (s: number, b: unknown, h?: Record<string, string>) => void,
  ): unknown {
    const err = (status: number, reason: string) =>
      send(status, { error: { code: status, errors: [{ reason }] } });
    const auth = /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1];
    const t = auth ? this.tokens.get(auth) : undefined;
    if (!t || t.expired) return err(401, "authError");
    const fields = url.searchParams.get("fields") ?? "";
    if (method === "POST" && url.searchParams.get("uploadType") === "resumable") {
      if (t.scopes.length === 1 && t.scopes[0]?.endsWith("/drive.readonly"))
        return err(403, "insufficientFilePermissions");
      const m = JSON.parse(body || "{}") as {
        name?: string;
        parents?: string[];
        mimeType?: string;
        appProperties?: Record<string, string>;
      };
      const parent = this.files.get(m.parents?.[0] ?? "");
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
      });
      return send(
        200,
        {},
        { location: `${this.endpoints.driveUpload}/files?uploadType=resumable&upload_id=${id}` },
      );
    }
    if (method === "PUT") {
      const s = this.sessions.get(url.searchParams.get("upload_id") ?? "");
      if (!s) return err(404, "notFound");
      const range = /^bytes (?:(\d+)-(\d+)|\*)\/(\d+)$/.exec(
        String(req.headers["content-range"] ?? ""),
      );
      if (!range) return err(400, "invalid");
      const resource = () => {
        const f = this.files.get(s.fileId as string) as FakeFile;
        return pick(this.project(f), fields);
      };
      const status = () =>
        s.fileId
          ? send(200, resource())
          : send(
              308,
              undefined,
              s.received.length > 0 ? { range: `bytes=0-${s.received.length - 1}` } : {},
            );
      if (range[1] === undefined) return status();
      const a = Number(range[1]);
      this.uploadedBytes += raw.length;
      if (a !== s.received.length || raw.length !== Number(range[2]) - a + 1) return status();
      const final = Number(range[2]) + 1 >= s.total;
      const cut = this.cutUpload[0];
      if (cut && cut.times > 0) {
        cut.times--;
        if (cut.times === 0) this.cutUpload.shift();
        const keep = Math.floor(cut.commitBytes / (256 * 1024)) * 256 * 1024;
        s.received = Buffer.concat([s.received, raw.subarray(0, keep)]);
        req.socket.destroy();
        return undefined;
      }
      // Google commits whole 256 KiB blocks of a non-final chunk.
      const take = final ? raw.length : Math.floor(raw.length / (256 * 1024)) * 256 * 1024;
      s.received = Buffer.concat([s.received, raw.subarray(0, take)]);
      if (!final || s.received.length < s.total) return status();
      const f = this.make({
        id: `new${randomBytes(8).toString("hex")}`,
        name: s.name,
        mimeType: s.mimeType,
        parents: [s.parent],
        appProperties: s.appProperties,
        createdByClient: s.clientId,
        ...(this.files.get(s.parent)?.driveId
          ? { driveId: this.files.get(s.parent)?.driveId as string }
          : {}),
      });
      f.content = s.received;
      f.size = s.received.length;
      f.md5Checksum = createHash("md5").update(s.received).digest("hex");
      this.files.set(f.id, f);
      s.fileId = f.id;
      this.touch(f.id);
      return send(200, resource());
    }
    return err(404, "notFound");
  }

  // --- Drive ------------------------------------------------------------------------------------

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
    url: URL,
    body: string,
    req: IncomingMessage,
    res: ServerResponse,
    send: (s: number, b: unknown, h?: Record<string, string>) => void,
  ): unknown {
    const err = (status: number, reason: string) =>
      send(status, { error: { code: status, errors: [{ reason }] } });
    const auth = /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1];
    const t = auth ? this.tokens.get(auth) : undefined;
    if (!t || t.expired) return err(401, "authError");
    const path = url.pathname.slice("/drive/v3".length);
    const fields = url.searchParams.get("fields") ?? "";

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
      const raw = url.searchParams.get("pageToken") ?? "";
      if (!/^\d+$/.test(raw)) return err(400, "invalid");
      const from = Number(raw);
      if (from < this.minChangeToken) return err(410, "gone");
      const latest = new Map<string, number>();
      for (const c of this.changeLog) if (c.seq > from) latest.set(c.fileId, c.seq);
      const all = [...latest.entries()].sort((a, b) => a[1] - b[1]);
      const size = Number(url.searchParams.get("pageSize") ?? 100);
      const page = all.slice(0, size);
      const more = all.length > size;
      const mask = fields.replace(/^.*?changes\((.*)\)$/, "$1");
      const changes = page.map(([id]) => {
        const f = this.files.get(id);
        if (!f || this.removedIds.has(id)) return { removed: true, fileId: id };
        const fileMask = /file\((.*)\)/.exec(mask)?.[1] ?? "";
        return { removed: false, fileId: id, file: pick(this.project(f), fileMask) };
      });
      const lastSeq = page.length > 0 ? (page[page.length - 1] as [string, number])[1] : from;
      return send(200, {
        changes,
        ...(more ? { nextPageToken: String(lastSeq) } : { newStartPageToken: String(this.seq) }),
      });
    }

    if (path === "/drives" && method === "GET") {
      const size = Number(url.searchParams.get("pageSize") ?? 100);
      const off = Number(url.searchParams.get("pageToken") ?? 0);
      const page = this.sharedDrives.slice(off, off + size);
      return send(200, {
        drives: page,
        ...(off + size < this.sharedDrives.length ? { nextPageToken: String(off + size) } : {}),
      });
    }

    const resolve = (id: string) => this.files.get(id === "root" ? this.myDriveRoot : id);

    if (path === "/files" && method === "GET") {
      const q = (url.searchParams.get("q") ?? "").replace(
        /^'root' in parents/,
        `'${this.myDriveRoot}' in parents`,
      );
      const all = [...this.files.values()].filter(
        (f) => f.id !== this.myDriveRoot && this.visible(f, t),
      );
      const matched = all.filter((f) => matches(f, q));
      const size = Number(url.searchParams.get("pageSize") ?? 100);
      const off = Number(url.searchParams.get("pageToken") ?? 0);
      const page = matched.slice(off, off + size);
      return send(200, {
        files: page.map((f) => pick(this.project(f), fields.replace(/^.*?files\((.*)\)$/, "$1"))),
        ...(off + size < matched.length ? { nextPageToken: String(off + size) } : {}),
      });
    }
    if (path === "/files" && method === "POST") {
      if (t.scopes.length === 1 && t.scopes[0]?.endsWith("/drive.readonly"))
        return err(403, "insufficientFilePermissions");
      const m = JSON.parse(body || "{}") as Partial<FakeFile>;
      const parent = resolve((m.parents ?? ["root"])[0] ?? "root");
      if (!parent || (!this.visible(parent, t) && parent.id !== this.myDriveRoot))
        return err(404, "notFound");
      if (t.kind === "sa" && !parent.driveId) return err(403, "storageQuotaExceeded");
      const f = this.make({
        id: `new${randomBytes(8).toString("hex")}`,
        name: m.name ?? "Untitled",
        mimeType: m.mimeType ?? "application/octet-stream",
        parents: [parent.id],
        appProperties: m.appProperties ?? {},
        createdByClient: t.clientId,
        ...(parent.driveId ? { driveId: parent.driveId } : {}),
      });
      this.files.set(f.id, f);
      this.touch(f.id);
      return send(200, pick(this.project(f), fields));
    }
    const one = /^\/files\/([^/]+)$/.exec(path);
    if (one) {
      const f = resolve(decodeURIComponent(one[1] as string));
      if (!f || (!this.visible(f, t) && f.id !== this.myDriveRoot)) return err(404, "notFound");
      if (method === "GET") {
        if (url.searchParams.get("alt") === "media") {
          const content = f.content ?? Buffer.alloc(0);
          const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? "");
          let a = 0;
          let b = content.length - 1;
          if (range) {
            a = Number(range[1]);
            b = range[2] ? Math.min(Number(range[2]), content.length - 1) : content.length - 1;
          }
          const body = content.subarray(a, b + 1);
          res.writeHead(range ? 206 : 200, {
            ...(range ? { "content-range": `bytes ${a}-${b}/${content.length}` } : {}),
            "content-length": body.length,
          });
          const cut = this.cutMedia[0];
          const finish = () => {
            if (cut && cut.times > 0) {
              cut.times--;
              if (cut.times === 0) this.cutMedia.shift();
              res.write(body.subarray(0, cut.bytes), () => req.socket.destroy());
              return;
            }
            res.end(body);
          };
          if (this.mediaDelayMs > 0) setTimeout(finish, this.mediaDelayMs);
          else finish();
          return;
        }
        return send(200, pick(this.project(f), fields));
      }
      if (method === "PATCH") {
        const m = JSON.parse(body || "{}") as { name?: string; trashed?: boolean };
        if (m.name !== undefined) f.name = m.name;
        if (m.trashed !== undefined) f.trashed = m.trashed;
        const add = url.searchParams.get("addParents");
        const rem = url.searchParams.get("removeParents");
        if (rem) f.parents = f.parents.filter((p) => p !== rem);
        if (add) f.parents.push(add);
        this.touch(f.id);
        return send(200, pick(this.project(f), fields));
      }
    }
    err(404, "notFound");
  }
}

function unq(s: string): string {
  return s.replace(/\\(['\\])/g, "$1");
}

/** The `q` subset the client uses: parents, trashed, name, mimeType, appProperties has. */
function matches(f: FakeFile, q: string): boolean {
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
      throw new Error(`fake drive: unsupported query clause: ${c}`);
    }
  }
  return true;
}

/** Field projection for `a,b(c,d)`; an empty mask returns the default (id, name, mimeType). */
function pick(obj: Record<string, unknown>, mask: string): Record<string, unknown> {
  if (!mask) return { id: obj.id, name: obj.name, mimeType: obj.mimeType };
  const parts: string[] = [];
  let depth = 0;
  let cur = "";
  for (const ch of mask) {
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

export async function startFakeDrive(): Promise<FakeDrive> {
  return new FakeDrive().start();
}
