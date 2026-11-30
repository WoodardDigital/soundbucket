import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** The default sentinel API key, the same one the server's in-process Lidarr fake uses. */
export const DEFAULT_LIDARR_API_KEY = "sentinel-lidarr-api-key-0123456789abcdef";

export interface S3Config {
  endpoint: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  region: string;
}

export interface Config {
  port: number;
  /** Base embedded in feed, enclosure and cover URLs. No trailing slash. */
  publicBase: string;
  catalogPath: string;
  /** Null when no S3 endpoint is configured (complete() then answers 503). */
  s3: S3Config | null;
  /** Key prefix of the Lidarr library in the bucket: "" or ending in "/". */
  libraryPrefix: string;
  sbUrl: string;
  webhookPassword: string;
  lidarrApiKey: string;
  autoCompleteSeconds: number;
  /** Base of every server-to-server Google URL the fakes emit (upload Location). No trailing slash. */
  googleBase: string;
  googleClientId: string;
  googleClientSecret: string;
  /** Skip the consent page: redirect straight back with a code. */
  googleAutoConsent: boolean;
  /** Directory for generated state (the service-account key). Falls back to a temp dir if unwritable. */
  stateDir: string;
  /** Explicit key file override (FAKES_GOOGLE_SERVICE_ACCOUNT), else `<stateDir>/google-service-account.json`. */
  googleServiceAccountPath: string | null;
  logLevel: "silent" | "error" | "info" | "debug";
}

const here = fileURLToPath(new URL(".", import.meta.url));

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const e = (k: string): string | undefined => {
    const v = env[k]?.trim();
    return v ? v : undefined;
  };
  const num = (k: string, d: number): number => {
    const n = Number(e(k) ?? d);
    return Number.isFinite(n) && n >= 0 ? n : d;
  };
  const prefixRaw = env.FAKES_LIDARR_LIBRARY_PREFIX ?? "music/";
  const prefix = prefixRaw === "" ? "" : `${prefixRaw.replace(/^\/+/, "").replace(/\/+$/, "")}/`;
  const endpoint = e("FAKES_S3_ENDPOINT");
  const log = e("FAKES_LOG") ?? "info";
  return {
    port: num("FAKES_PORT", 9100),
    publicBase: (e("FAKES_PUBLIC_BASE") ?? "http://fakes:9100").replace(/\/+$/, ""),
    catalogPath: e("FAKES_CATALOG")
      ? resolve(e("FAKES_CATALOG") as string)
      : resolve(here, "../catalog.json"),
    s3: endpoint
      ? {
          endpoint,
          bucket: e("FAKES_S3_BUCKET") ?? "soundbucket",
          accessKeyId: e("FAKES_S3_ACCESS_KEY_ID") ?? "",
          secretAccessKey: e("FAKES_S3_SECRET_ACCESS_KEY") ?? "",
          region: e("FAKES_S3_REGION") ?? "us-east-1",
        }
      : null,
    libraryPrefix: prefix === "/" ? "" : prefix,
    sbUrl: (e("FAKES_SB_URL") ?? "http://soundbucket:8080").replace(/\/+$/, ""),
    webhookPassword: e("FAKES_LIDARR_WEBHOOK_PASSWORD") ?? "",
    lidarrApiKey: e("FAKES_LIDARR_API_KEY") ?? DEFAULT_LIDARR_API_KEY,
    autoCompleteSeconds: num("FAKES_LIDARR_AUTO_COMPLETE_SECONDS", 0),
    googleBase: (e("FAKES_PUBLIC_GOOGLE_BASE") ?? "https://fakes.testbed/google").replace(/\/+$/, ""),
    googleClientId: e("FAKES_GOOGLE_CLIENT_ID") ?? "testbed-client-id.apps.googleusercontent.com",
    googleClientSecret: e("FAKES_GOOGLE_CLIENT_SECRET") ?? "testbed-client-secret",
    googleAutoConsent: e("FAKES_GOOGLE_AUTO_CONSENT") === "1",
    stateDir: resolve(e("FAKES_STATE_DIR") ?? "/state"),
    googleServiceAccountPath: e("FAKES_GOOGLE_SERVICE_ACCOUNT")
      ? resolve(e("FAKES_GOOGLE_SERVICE_ACCOUNT") as string)
      : null,
    logLevel: (["silent", "error", "info", "debug"].includes(log)
      ? log
      : "info") as Config["logLevel"],
  };
}
