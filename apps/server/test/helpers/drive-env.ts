import type { DriveSettings } from "../../src/config.js";
import { createDrive, type DriveService } from "../../src/drive/index.js";
import { type FakeDrive, startFakeDrive } from "./fake-drive.js";
import { type Account, type HttpEnv, makeHttpEnv, PUBLIC_URL } from "./http-env.js";

export const SERVER_CLIENT_ID = "server-app-123456.apps.googleusercontent.com";
export const SERVER_CLIENT_SECRET = "SENTINEL-SERVER-CLIENT-SECRET-0001";
export const USER_CLIENT_ID = "user-app-654321.apps.googleusercontent.com";
export const USER_CLIENT_SECRET = "SENTINEL-USER-CLIENT-SECRET-0002";

export const driveSettings = (over: Partial<DriveSettings> = {}): DriveSettings => ({
  enabled: true,
  modes: ["byo", "service_account", "server"],
  clientId: SERVER_CLIENT_ID,
  clientSecret: SERVER_CLIENT_SECRET,
  appScope: "file",
  broadScopeAck: false,
  maxLibrariesPerUser: 3,
  readOnly: false,
  allowSharedUploads: false,
  rpsPerCredential: 50,
  maxStreamsPerLibrary: 4,
  maxStreamsPerUser: 6,
  maxStreamsGlobal: 16,
  cacheBytes: 0,
  pollSeconds: 0,
  fullScanCron: "0 4 * * 0",
  maxFiles: 50_000,
  redirectUri: `${PUBLIC_URL}/api/drive/oauth/callback`,
  ...over,
});

export interface DriveEnvOptions {
  config?: Partial<DriveSettings>;
  secretKey?: string;
  /** Fake clock for the Drive service (default: real time). */
  now?: () => number;
  /** `SB_ANDROID_CERT_SHA256` (App Links for the native app's Drive return). */
  androidCertSha256?: string[];
}

export interface Signed {
  account: Account;
  cookie: string;
}

/** Fake Google + app + Drive service on one temp DB. Users get Drive access unless `canUseDrive: false`. */
export async function makeDriveEnv(o: DriveEnvOptions = {}) {
  const fake = await startFakeDrive();
  fake.registerClient(SERVER_CLIENT_ID, SERVER_CLIENT_SECRET);
  fake.registerClient(USER_CLIENT_ID, USER_CLIENT_SECRET);
  let drive!: DriveService;
  const http: HttpEnv = makeHttpEnv({
    secretKey: o.secretKey,
    auth: { requireTotp: "none" },
    androidCertSha256: o.androidCertSha256,
    drive: ({ env, metrics, logger }) => {
      drive = createDrive({
        db: env.opened.db,
        config: driveSettings(o.config),
        secrets: env.svc.secrets,
        metrics,
        logger: logger as never,
        version: "test",
        now: o.now,
        endpoints: fake.endpoints,
        sleep: async () => undefined,
        random: () => 0.5,
      });
      return drive;
    },
  });

  async function user(
    name: string,
    p: { admin?: boolean; canUseDrive?: boolean } = {},
  ): Promise<Signed> {
    const account = await http.addUser(name, { admin: p.admin });
    if (p.canUseDrive !== false && !p.admin)
      http.svc.users.update(account.id, { canUseDrive: true });
    const { cookie } = await http.login(account);
    // Admins are held to TOTP by default; tests that need an admin turn it off in the env options.
    return { account, cookie };
  }

  const as = (s: Signed) => ({ cookie: s.cookie });

  /** Mode A: create, authorize, consent at the fake, callback. Returns the connection id and callback response. */
  async function connectByo(
    s: Signed,
    c: { scopeLevel?: "read" | "write"; consent?: Parameters<FakeDrive["consent"]>[1] } = {},
  ) {
    const created = await http.api.post(
      "/api/drive/connections",
      {
        mode: "byo",
        label: "mine",
        scopeLevel: c.scopeLevel ?? "read",
        clientId: USER_CLIENT_ID,
        clientSecret: USER_CLIENT_SECRET,
      },
      as(s),
    );
    if (created.statusCode !== 201) throw new Error(`create failed: ${created.body}`);
    const id = created.json().connection.id as string;
    const cb = await authorizeAndCallback(s, id, c.consent);
    return { id, cb };
  }

  async function authorizeAndCallback(
    s: Signed,
    id: string,
    consent?: Parameters<FakeDrive["consent"]>[1],
    body: unknown = {},
  ) {
    const auth = await http.api.post(`/api/drive/connections/${id}/authorize`, body, as(s));
    if (auth.statusCode !== 200)
      throw new Error(`authorize failed: ${auth.statusCode} ${auth.body}`);
    const authUrl = auth.json().authUrl as string;
    const visit = fake.consent(authUrl, consent);
    const cb = await http.api.get(`/api/drive/oauth/callback?${visit.callbackQuery}`, as(s));
    return Object.assign(cb, { authUrl, visit });
  }

  return {
    fake,
    http,
    drive,
    user,
    as,
    connectByo,
    authorizeAndCallback,
    async cleanup() {
      await http.cleanup();
      await fake.stop();
    },
  };
}

export type DriveEnv = Awaited<ReturnType<typeof makeDriveEnv>>;
