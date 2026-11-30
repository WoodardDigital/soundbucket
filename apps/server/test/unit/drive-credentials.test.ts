import { generateKeyPairSync } from "node:crypto";
import { pino } from "pino";
import { describe, expect, it } from "vitest";
import { createSecrets, DecryptError, driveAad, KEY_INFO } from "../../src/auth/crypto.js";
import { ConfigError, loadConfig, redactConfig } from "../../src/config.js";
import { parseFolderRef } from "../../src/drive/folder.js";
import { computeWritable } from "../../src/drive/service.js";
import {
  ServiceAccountKeyError,
  validateServiceAccountKey,
} from "../../src/drive/service-account.js";
import { escapeQ } from "../../src/google/drive.js";
import { newPkce } from "../../src/google/tokens.js";
import { REDACT_PATHS } from "../../src/lib/logger.js";

const KEY = "insecure-test-key-do-not-use-in-prod-0123456789";

describe("credential sealing (6a.2)", () => {
  const s = createSecrets(KEY);

  it("uses its own label, not the TOTP key", () => {
    expect(KEY_INFO.driveCredentials).toBe("soundbucket/v1/drive-credentials");
    const env = s.sealCredential("hello", "x");
    expect(() => s.decrypt(env, "x")).toThrow(DecryptError); // TOTP key cannot open it
    const totp = s.encrypt("hello", "x");
    expect(() => s.openCredential(totp, "x")).toThrow(DecryptError);
  });

  it("round-trips with the right AAD and refuses every other context", () => {
    const aad = driveAad("cred-1", "user-1", "refresh");
    const env = s.sealCredential("1//refresh-token", aad);
    expect(s.openCredential(env, aad)).toBe("1//refresh-token");
    for (const other of [
      driveAad("cred-2", "user-1", "refresh"), // another row
      driveAad("cred-1", "user-2", "refresh"), // another user
      driveAad("cred-1", "user-1", "client"), // another field (swap client_enc and refresh_enc)
      driveAad("cred-1", "user-1", "sakey"),
    ]) {
      expect(() => s.openCredential(env, other)).toThrow(DecryptError);
    }
  });

  it("does not open under a different SB_SECRET_KEY", () => {
    const aad = driveAad("c", "u", "refresh");
    const env = s.sealCredential("t", aad);
    expect(() => createSecrets(`${KEY}!`).openCredential(env, aad)).toThrow(DecryptError);
  });

  it("makes a fresh ciphertext every time", () => {
    const aad = driveAad("c", "u", "refresh");
    expect(s.sealCredential("t", aad)).not.toBe(s.sealCredential("t", aad));
  });
});

describe("service-account key validation (6a.4 mode B)", () => {
  const pem = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({
    type: "pkcs8",
    format: "pem",
  }) as string;
  const good = {
    type: "service_account",
    client_email: "sb@proj-1.iam.gserviceaccount.com",
    private_key: pem,
    token_uri: "https://evil.example.test/token",
    private_key_id: "kid",
    project_id: "p",
    client_id: "1",
  };

  it("keeps only client_email and private_key, ignoring token_uri", () => {
    const k = validateServiceAccountKey(JSON.stringify(good));
    expect(Object.keys(k).sort()).toEqual(["client_email", "private_key"]);
  });

  it.each([
    ["not json", "{nope", "not_json"],
    ["an array", "[]", "not_json"],
    [
      "an oauth client file",
      JSON.stringify({ installed: { client_id: "x" } }),
      "oauth_client_json",
    ],
    ["a web oauth client file", JSON.stringify({ web: { client_id: "x" } }), "oauth_client_json"],
    ["another type", JSON.stringify({ ...good, type: "authorized_user" }), "not_service_account"],
    ["a bad email", JSON.stringify({ ...good, client_email: "me@gmail.com" }), "bad_email"],
    [
      "a bad key",
      JSON.stringify({ ...good, private_key: "-----BEGIN PRIVATE KEY-----\nAAAA" }),
      "bad_private_key",
    ],
    ["an oversize file", JSON.stringify({ ...good, pad: "x".repeat(17_000) }), "too_large"],
  ])("rejects %s", (_n, input, problem) => {
    try {
      validateServiceAccountKey(input);
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(ServiceAccountKeyError);
      expect((e as ServiceAccountKeyError).problem).toBe(problem);
    }
  });
});

describe("folder reference parser (hostile input)", () => {
  const id = "1AbCdEfGhIjKlMnOpQrStUvWxYz_-0123";
  it.each([
    [id, { kind: "id", id }],
    [`https://drive.google.com/drive/folders/${id}`, { kind: "id", id }],
    [`https://drive.google.com/drive/folders/${id}?usp=sharing`, { kind: "id", id }],
    [`https://drive.google.com/drive/u/1/folders/${id}`, { kind: "id", id }],
    [`https://drive.google.com/open?id=${id}`, { kind: "id", id }],
    ["root", { kind: "root" }],
    [" ROOT ", { kind: "root" }],
    ["https://drive.google.com/open?id=root", { kind: "root" }],
  ])("accepts %s", (input, out) => {
    expect(parseFolderRef(input)).toEqual(out);
  });

  it.each([
    "",
    "short",
    `http://drive.google.com/drive/folders/${id}`,
    `https://evil.test/drive/folders/${id}`,
    `https://drive.google.com.evil.test/drive/folders/${id}`,
    `https://user:pw@drive.google.com/drive/folders/${id}`,
    `https://drive.google.com/drive/folders/${id}/../../x`,
    `${id}'; drop`,
    "../../etc/passwd",
    "x".repeat(5000),
    `javascript:alert(1)//${id}`,
  ])("rejects %j", (input) => {
    expect(parseFolderRef(input).kind).toBe("invalid");
  });
});

describe("misc pure pieces", () => {
  it("escapes Drive query literals (quotes, backslashes, unicode)", () => {
    expect(escapeQ("it's")).toBe("it\\'s");
    expect(escapeQ("a\\b")).toBe("a\\\\b");
    expect(escapeQ("\\'")).toBe("\\\\\\'");
    expect(escapeQ("日本語 ☃")).toBe("日本語 ☃");
  });

  it("makes a PKCE S256 pair", () => {
    const { verifier, challenge } = newPkce();
    expect(verifier.length).toBeGreaterThanOrEqual(43);
    expect(challenge).not.toBe(verifier);
    expect(newPkce().verifier).not.toBe(verifier);
  });

  it("computes write capability (6a.4 quota rule)", () => {
    const base = {
      mode: "byo",
      scopeLevel: "write",
      serverReadOnly: false,
      driveId: null,
      canAddChildren: true,
    } as const;
    expect(computeWritable(base)).toEqual({ writable: true, writeBlockedReason: null });
    expect(computeWritable({ ...base, scopeLevel: "read" }).writeBlockedReason).toBe(
      "read_only_scope",
    );
    expect(computeWritable({ ...base, serverReadOnly: true }).writeBlockedReason).toBe(
      "server_read_only",
    );
    expect(computeWritable({ ...base, canAddChildren: false }).writeBlockedReason).toBe(
      "folder_read_only",
    );
    expect(computeWritable({ ...base, mode: "service_account" }).writeBlockedReason).toBe(
      "service_account_needs_shared_drive",
    );
    expect(computeWritable({ ...base, mode: "service_account", driveId: "d1" }).writable).toBe(
      true,
    );
  });
});

describe("Drive config (6a.1)", () => {
  const env = {
    SB_S3_ENDPOINT: "http://localhost:9000",
    SB_S3_BUCKET: "media",
    SB_S3_ACCESS_KEY_ID: "AKID",
    SB_S3_SECRET_ACCESS_KEY: "SECRET",
    SB_SECRET_KEY: KEY,
    SB_PUBLIC_URL: "https://sb.example.test",
  };

  it("defaults: off, byo and service_account, file scope, redirect URI derived", () => {
    const c = loadConfig(env).drive;
    expect(c.enabled).toBe(false);
    expect(c.modes).toEqual(["byo", "service_account"]);
    expect(c.appScope).toBe("file");
    expect(c.maxLibrariesPerUser).toBe(3);
    expect(c.rpsPerCredential).toBe(8);
    expect(c.cacheBytes).toBe(2 * 1024 ** 3);
    expect(c.pollSeconds).toBe(300);
    expect(c.fullScanCron).toBe("0 4 * * 0");
    expect(c.maxFiles).toBe(50_000);
    expect(c.redirectUri).toBe("https://sb.example.test/api/drive/oauth/callback");
  });

  const fails = (extra: Record<string, string>, match: RegExp) => {
    try {
      loadConfig({ ...env, ...extra });
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(ConfigError);
      expect((e as ConfigError).issues.join("\n")).toMatch(match);
    }
  };

  it("validates every new variable", () => {
    fails({ SB_DRIVE_MODES: "byo,magic" }, /unknown mode "magic"/);
    fails({ SB_DRIVE_MODES: "server" }, /SB_DRIVE_CLIENT_ID and SB_DRIVE_CLIENT_SECRET/);
    fails({ SB_DRIVE_CLIENT_ID: "x.apps.googleusercontent.com" }, /both or neither/);
    fails({ SB_DRIVE_APP_SCOPE: "readonly" }, /SB_DRIVE_BROAD_SCOPE_ACK/);
    fails({ SB_DRIVE_APP_SCOPE: "full" }, /SB_DRIVE_BROAD_SCOPE_ACK/);
    fails({ SB_DRIVE_APP_SCOPE: "bogus" }, /SB_DRIVE_APP_SCOPE/);
    fails({ SB_DRIVE_MAX_LIBRARIES_PER_USER: "51" }, /0 and 50/);
    fails({ SB_DRIVE_RPS_PER_CREDENTIAL: "0" }, /1 and 50/);
    fails({ SB_DRIVE_RPS_PER_CREDENTIAL: "51" }, /1 and 50/);
    fails({ SB_DRIVE_MAX_STREAMS_PER_LIBRARY: "17" }, /1 and 16/);
    fails({ SB_DRIVE_MAX_STREAMS_PER_USER: "33" }, /1 and 32/);
    fails({ SB_DRIVE_MAX_STREAMS_GLOBAL: "129" }, /1 and 128/);
    fails({ SB_DRIVE_POLL_SECONDS: "30" }, /0 or an integer between 60 and 86400/);
    fails({ SB_DRIVE_POLL_SECONDS: "86401" }, /86400/);
    fails({ SB_DRIVE_FULL_SCAN_CRON: "not cron" }, /cron/);
    fails({ SB_DRIVE_CACHE_BYTES: "-1" }, /integer/);
    expect(loadConfig({ ...env, SB_DRIVE_POLL_SECONDS: "0" }).drive.pollSeconds).toBe(0);
    expect(loadConfig({ ...env, SB_DRIVE_CACHE_BYTES: "0" }).drive.cacheBytes).toBe(0);
  });

  it("accepts mode C with client, and broad scope with the acknowledgement", () => {
    const c = loadConfig({
      ...env,
      SB_DRIVE_ENABLED: "true",
      SB_DRIVE_MODES: "byo,service_account,server",
      SB_DRIVE_CLIENT_ID: "app.apps.googleusercontent.com",
      SB_DRIVE_CLIENT_SECRET: "SENTINEL-CFG-SECRET",
      SB_DRIVE_APP_SCOPE: "readonly",
      SB_DRIVE_BROAD_SCOPE_ACK: "true",
    }).drive;
    expect(c.modes).toContain("server");
    expect(c.appScope).toBe("readonly");
  });

  it("warns for a non-https public URL when enabled, but does not fail", () => {
    const c = loadConfig({
      ...env,
      SB_PUBLIC_URL: "http://192.168.1.5:8080",
      SB_DRIVE_ENABLED: "true",
    });
    expect(c.warnings.join("\n")).toMatch(/not https/);
    const ok = loadConfig({
      ...env,
      SB_PUBLIC_URL: "http://localhost:8080",
      SB_DRIVE_ENABLED: "true",
    });
    expect(ok.warnings.join("\n")).not.toMatch(/not https/);
  });

  it("redacts the client secret in the config dump", () => {
    const c = loadConfig({
      ...env,
      SB_DRIVE_MODES: "server",
      SB_DRIVE_CLIENT_ID: "app.apps.googleusercontent.com",
      SB_DRIVE_CLIENT_SECRET: "SENTINEL-CFG-SECRET",
    });
    expect(JSON.stringify(redactConfig(c))).not.toContain("SENTINEL-CFG-SECRET");
  });
});

describe("log redaction (rule 2)", () => {
  it("censors every Google secret field, top level and nested, and the Authorization header", () => {
    const lines: string[] = [];
    const log = pino(
      { level: "info", redact: { paths: REDACT_PATHS, censor: "[redacted]" } },
      { write: (l: string) => void lines.push(l) },
    );
    const secrets: Record<string, string> = {
      clientSecret: "S1",
      client_secret: "S2",
      refreshToken: "S3",
      refresh_token: "S4",
      accessToken: "S5",
      access_token: "S6",
      privateKey: "S7",
      private_key: "S8",
      authorizationCode: "S9",
      codeVerifier: "S10",
      code_verifier: "S11",
      oauthState: "S12",
      sessionUri: "S13",
      session_uri: "S14",
      serviceAccountKey: "S15",
      probeToken: "S16",
    };
    log.info(secrets, "top");
    log.info({ cred: secrets, req: { headers: { authorization: "Bearer S17" } } }, "nested");
    const out = lines.join("\n");
    for (let i = 1; i <= 17; i++) expect(out).not.toMatch(new RegExp(`S${i}\\b`));
    expect(out).toContain("[redacted]");
  });
});
