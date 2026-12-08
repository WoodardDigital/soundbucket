import { readFileSync, statSync } from "node:fs";

/** Configuration, all from `SBF_*` environment variables (nothing is read from the command line). */
export interface Config {
  /** `https://soundbucket.example.com`, no trailing slash. */
  serverUrl: string;
  /** The worker token. Never logged, never put in an error message. */
  token: string;
  /** Optional Netscape cookies file, copied into each job's private directory. Never read into memory here. */
  cookiesFile: string | null;
  stateDir: string;
  /** The yt-dlp binary that runs (and is self-updated); seeded from `ytdlpBakedPath` when missing. */
  ytdlpPath: string;
  /** The pinned binary shipped in the image; copied to `ytdlpPath` when that is missing. */
  ytdlpBakedPath: string | null;
  ytdlpUpdate: "daily" | "startup" | "off";
  limitRateKbps: number;
  /** The JavaScript runtime handed to yt-dlp. */
  jsRuntime: string;
}

export class ConfigError extends Error {}

const TOKEN_RE = /^sbw_[A-Za-z0-9_-]{43}$/;

const isLoopback = (host: string) =>
  host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host === "::1";

export function loadConfig(env: Record<string, string | undefined>): Config {
  const raw = env.SBF_SERVER_URL?.trim();
  if (!raw)
    throw new ConfigError(
      "SBF_SERVER_URL is required (for example https://soundbucket.example.com)",
    );
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ConfigError("SBF_SERVER_URL is not a valid URL");
  }
  // https only; plain http is allowed to a loopback address for local testing and nothing else.
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopback(url.hostname))) {
    throw new ConfigError("SBF_SERVER_URL must be https:// (http:// only for localhost)");
  }
  if (url.username || url.password) {
    throw new ConfigError("SBF_SERVER_URL must not carry credentials");
  }
  const tokenFile = env.SBF_TOKEN_FILE?.trim() || "/run/secrets/sbf_token";
  let token: string;
  try {
    token = readFileSync(tokenFile, "utf8").trim();
  } catch {
    throw new ConfigError(`cannot read the token file ${tokenFile} (SBF_TOKEN_FILE)`);
  }
  // Never echo the value: only say what is wrong.
  if (!TOKEN_RE.test(token))
    throw new ConfigError("the token file does not hold a worker token (sbw_...)");
  const cookiesFile = env.SBF_COOKIES_FILE?.trim() || null;
  if (cookiesFile) {
    try {
      if (!statSync(cookiesFile).isFile()) throw new Error("not a file");
    } catch {
      throw new ConfigError(`cannot read the cookies file ${cookiesFile} (SBF_COOKIES_FILE)`);
    }
  }
  const update = (env.SBF_YTDLP_UPDATE?.trim() || "daily") as Config["ytdlpUpdate"];
  if (!["daily", "startup", "off"].includes(update)) {
    throw new ConfigError("SBF_YTDLP_UPDATE must be daily, startup or off");
  }
  const rate = Number(env.SBF_LIMIT_RATE_KBPS ?? "0");
  if (!Number.isInteger(rate) || rate < 0)
    throw new ConfigError("SBF_LIMIT_RATE_KBPS must be a whole number");
  return {
    serverUrl: url.origin + url.pathname.replace(/\/+$/, ""),
    token,
    cookiesFile,
    stateDir: env.SBF_STATE_DIR?.trim() || "/state",
    ytdlpPath: env.SBF_YTDLP_PATH?.trim() || "yt-dlp",
    ytdlpBakedPath: env.SBF_YTDLP_BAKED_PATH?.trim() || null,
    ytdlpUpdate: update,
    limitRateKbps: rate,
    jsRuntime: env.SBF_JS_RUNTIME?.trim() || "node",
  };
}
