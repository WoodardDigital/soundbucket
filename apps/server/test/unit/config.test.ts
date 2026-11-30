import { describe, expect, it } from "vitest";
import { ConfigError, loadConfig, redactConfig } from "../../src/config.js";

const base = {
  SB_S3_ENDPOINT: "http://localhost:9000",
  SB_S3_BUCKET: "media",
  SB_S3_ACCESS_KEY_ID: "AKID",
  SB_S3_SECRET_ACCESS_KEY: "SECRET",
  SB_SECRET_KEY: "insecure-test-key-do-not-use-in-prod-0123456789",
  SB_PUBLIC_URL: "http://localhost:8080",
};

describe("loadConfig", () => {
  it("parses SB_ANDROID_CERT_SHA256 (colon or plain hex, normalised, de-duplicated)", () => {
    expect(loadConfig(base).androidCertSha256).toEqual([]);
    const fp = `${"ab:".repeat(31)}cd`;
    const c = loadConfig({
      ...base,
      SB_ANDROID_CERT_SHA256: ` ${fp} , ${"ab".repeat(31)}CD,${"01".repeat(32)}`,
    });
    expect(c.androidCertSha256).toEqual([`${"AB:".repeat(31)}CD`, `${"01:".repeat(31)}01`]);
    for (const bad of [
      "nope",
      "AB:CD",
      `${"AB:".repeat(32)}CD`,
      `${"XY".repeat(32)}`,
      `${"A:BB".repeat(16)}`,
    ]) {
      expect(() => loadConfig({ ...base, SB_ANDROID_CERT_SHA256: bad }), bad).toThrow(ConfigError);
    }
  });

  it("applies defaults", () => {
    const c = loadConfig(base);
    expect(c.dataDir).toBe("/data");
    expect(c.dbPath).toBe("/data/soundbucket.db");
    expect(c.tmpDir).toBe("/data/tmp");
    expect(c.host).toBe("0.0.0.0");
    expect(c.port).toBe(8080);
    expect(c.logLevel).toBe("info");
    expect(c.logPretty).toBe(false);
    expect(c.s3.region).toBe("us-east-1");
    expect(c.s3.forcePathStyle).toBe(false);
    expect(c.s3.readOnly).toBe(false);
    expect(c.backup.target).toEqual({
      kind: "s3",
      bucket: "media",
      prefix: "_system/backups/",
      sameBucketAsMedia: true,
    });
    expect(c.backup.cron).toBe("0 3,15 * * *");
    expect(c.backup.verifyCron).toBe("30 4 * * 0");
    expect([c.backup.keepRecent, c.backup.keepWeekly, c.backup.keepMonthly]).toEqual([14, 8, 6]);
    expect(c.backup.maxAgeHours).toBe(24);
    expect(c.backup.autoRestore).toBe(false);
    expect(c.warnings).toEqual([]);
  });

  it("parses SB_CLIENT_IP_HEADER (lower-cased) and warns when no proxies are trusted", () => {
    expect(loadConfig(base).clientIpHeader).toBeUndefined();
    const c = loadConfig({
      ...base,
      SB_CLIENT_IP_HEADER: "CF-Connecting-IP",
      SB_TRUSTED_PROXIES: "10.0.0.0/8",
    });
    expect(c.clientIpHeader).toBe("cf-connecting-ip");
    expect(c.warnings).toEqual([]);
    const w = loadConfig({ ...base, SB_CLIENT_IP_HEADER: "cf-connecting-ip" });
    expect(w.warnings.join()).toContain("SB_CLIENT_IP_HEADER");
    expect(() => loadConfig({ ...base, SB_CLIENT_IP_HEADER: "bad header" })).toThrow(ConfigError);
  });

  it("parses booleans", () => {
    for (const [v, expected] of [
      ["true", true],
      ["1", true],
      ["YES", true],
      ["false", false],
      ["0", false],
      ["no", false],
    ] as const) {
      expect(loadConfig({ ...base, SB_S3_FORCE_PATH_STYLE: v }).s3.forcePathStyle).toBe(expected);
    }
    expect(() => loadConfig({ ...base, SB_S3_FORCE_PATH_STYLE: "maybe" })).toThrow(ConfigError);
  });

  it("lists every missing required var", () => {
    try {
      loadConfig({});
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigError);
      const issues = (err as ConfigError).issues.join("\n");
      for (const v of [
        "SB_S3_ENDPOINT",
        "SB_S3_BUCKET",
        "SB_S3_ACCESS_KEY_ID",
        "SB_S3_SECRET_ACCESS_KEY",
        "SB_SECRET_KEY",
      ]) {
        expect(issues).toContain(v);
      }
    }
  });

  it("normalises url, prefix and proxies", () => {
    const c = loadConfig({
      ...base,
      SB_PUBLIC_URL: "https://sb.example.com//",
      SB_BACKUP_S3_PREFIX: "bk",
      SB_TRUSTED_PROXIES: "10.0.0.0/8, 172.16.0.0/12",
      SB_DATA_DIR: "/tmp/x",
    });
    expect(c.publicUrl).toBe("https://sb.example.com");
    expect(c.backup.target).toMatchObject({ kind: "s3", prefix: "bk/" });
    expect(c.trustedProxies).toEqual(["10.0.0.0/8", "172.16.0.0/12"]);
  });

  it("fails fast with a clear message when SB_PUBLIC_URL is missing or empty", () => {
    const { SB_PUBLIC_URL: _omit, ...without } = base;
    for (const env of [
      without,
      { ...without, SB_PUBLIC_URL: "" },
      { ...base, SB_PUBLIC_URL: " " },
    ]) {
      let err: unknown;
      try {
        loadConfig(env);
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(ConfigError);
      expect((err as ConfigError).message).toMatch(
        /SB_PUBLIC_URL: is required.*https:\/\/sb\.example\.com/,
      );
    }
  });

  it("rejects bad port and url", () => {
    expect(() => loadConfig({ ...base, SB_PORT: "99999" })).toThrow(ConfigError);
    expect(() => loadConfig({ ...base, SB_PUBLIC_URL: "nope" })).toThrow(ConfigError);
  });

  it("read-only + same bucket falls back to local with a warning", () => {
    const c = loadConfig({ ...base, SB_S3_READ_ONLY: "true", SB_DATA_DIR: "/d" });
    expect(c.s3.readOnly).toBe(true);
    expect(c.backup.target).toEqual({ kind: "local", dir: "/d/backups" });
    expect(c.warnings.some((w) => w.includes("SB_S3_READ_ONLY"))).toBe(true);
    expect(c.warnings.some((w) => w.includes("locally only"))).toBe(true);
  });

  it("read-only with a separate backup bucket stays s3 and writable", () => {
    const c = loadConfig({
      ...base,
      SB_S3_READ_ONLY: "true",
      SB_BACKUP_S3_BUCKET: "backups",
    });
    expect(c.backup.target).toEqual({
      kind: "s3",
      bucket: "backups",
      prefix: "_system/backups/",
      sameBucketAsMedia: false,
    });
    expect(c.warnings).toEqual([]);
  });

  describe("separate backup credentials", () => {
    const sep = {
      ...base,
      SB_S3_READ_ONLY: "true",
      SB_BACKUP_S3_BUCKET: "shared-bucket",
      SB_BACKUP_S3_PREFIX: "soundbucket/backups/",
      SB_BACKUP_S3_ENDPOINT: "https://us-east-2.objects.example.com",
      SB_BACKUP_S3_ACCESS_KEY_ID: "BKID",
      SB_BACKUP_S3_SECRET_ACCESS_KEY: "BKSECRET",
      SB_BACKUP_S3_FORCE_PATH_STYLE: "true",
      SB_BACKUP_S3_REGION: "us-east-2",
    };

    it("is absent by default, so backups reuse the media connection", () => {
      expect(loadConfig(base).backup.s3).toBeUndefined();
    });

    it("builds its own settings, never read-only", () => {
      const c = loadConfig(sep);
      expect(c.backup.target).toEqual({
        kind: "s3",
        bucket: "shared-bucket",
        prefix: "soundbucket/backups/",
        sameBucketAsMedia: false,
      });
      expect(c.backup.s3).toEqual({
        endpoint: "https://us-east-2.objects.example.com",
        region: "us-east-2",
        bucket: "shared-bucket",
        accessKeyId: "BKID",
        secretAccessKey: "BKSECRET",
        forcePathStyle: true,
        readOnly: false,
      });
      expect(c.s3.readOnly).toBe(true);
      expect(c.warnings).toEqual([]);
    });

    it("endpoint, region and path style default to the media values", () => {
      const c = loadConfig({
        ...base,
        SB_S3_REGION: "eu-1",
        SB_S3_FORCE_PATH_STYLE: "true",
        SB_BACKUP_S3_BUCKET: "backups",
        SB_BACKUP_S3_ACCESS_KEY_ID: "BKID",
        SB_BACKUP_S3_SECRET_ACCESS_KEY: "BKSECRET",
      });
      expect(c.backup.s3).toMatchObject({
        endpoint: "http://localhost:9000",
        region: "eu-1",
        forcePathStyle: true,
        bucket: "backups",
      });
    });

    it("read-only media with the same bucket name but separate keys still backs up to S3", () => {
      const c = loadConfig({
        ...base,
        SB_S3_READ_ONLY: "true",
        SB_BACKUP_S3_ACCESS_KEY_ID: "BKID",
        SB_BACKUP_S3_SECRET_ACCESS_KEY: "BKSECRET",
      });
      expect(c.backup.target.kind).toBe("s3");
      expect(c.backup.target).toMatchObject({ sameBucketAsMedia: true });
      expect(c.backup.s3?.readOnly).toBe(false);
    });

    it("access key and secret must be set together", () => {
      for (const only of ["SB_BACKUP_S3_ACCESS_KEY_ID", "SB_BACKUP_S3_SECRET_ACCESS_KEY"]) {
        expect(() => loadConfig({ ...base, [only]: "x" })).toThrow(/set both or neither/);
      }
    });

    it("an endpoint without keys is an error (media keys are never sent elsewhere)", () => {
      expect(() =>
        loadConfig({ ...base, SB_BACKUP_S3_ENDPOINT: "https://elsewhere.example.com" }),
      ).toThrow(/SB_BACKUP_S3_ENDPOINT: needs/);
      expect(() => loadConfig({ ...base, SB_BACKUP_S3_ENDPOINT: "nope" })).toThrow(ConfigError);
    });

    it("region or path style without keys is ignored with a warning", () => {
      const c = loadConfig({ ...base, SB_BACKUP_S3_REGION: "x" });
      expect(c.backup.s3).toBeUndefined();
      expect(c.warnings.join()).toContain("SB_BACKUP_S3_REGION");
    });

    it("keeps the backup keys out of the config dump and the error text", () => {
      const text = JSON.stringify(redactConfig(loadConfig(sep)));
      expect(text).not.toContain("BKID");
      expect(text).not.toContain("BKSECRET");
      expect(text).toContain("shared-bucket");
      let msg = "";
      try {
        loadConfig({
          ...sep,
          SB_BACKUP_S3_SECRET_ACCESS_KEY: "",
          SB_BACKUP_S3_FORCE_PATH_STYLE: "x",
        });
      } catch (e) {
        msg = (e as Error).message;
      }
      expect(msg).not.toContain("BKID");
    });
  });

  it("explicit local target warns", () => {
    const c = loadConfig({ ...base, SB_BACKUP_TARGET: "local", SB_BACKUP_LOCAL_DIR: "/b" });
    expect(c.backup.target).toEqual({ kind: "local", dir: "/b" });
    expect(c.warnings).toHaveLength(1);
  });

  it("redacts secrets", () => {
    const c = loadConfig({ ...base, SB_METRICS_TOKEN: "tok" });
    const text = JSON.stringify(redactConfig(c));
    expect(text).not.toContain("SECRET");
    expect(text).not.toContain("AKID");
    expect(text).not.toContain('tok"');
    expect(text).toContain("media");
  });

  it("rejects invalid cron expressions and trusted proxies as config errors", () => {
    for (const bad of [
      { SB_BACKUP_CRON: "every day" },
      { SB_BACKUP_VERIFY_CRON: "61 * * * *" },
      { SB_TRUSTED_PROXIES: "10.0.0.0/8, nginx" },
      { SB_TRUSTED_PROXIES: "10.0.0.0/33" },
      { SB_TRUSTED_PROXIES: "true" },
    ]) {
      expect(() => loadConfig({ ...base, ...bad }), JSON.stringify(bad)).toThrow(ConfigError);
    }
    const c = loadConfig({
      ...base,
      SB_BACKUP_CRON: "*/5 * * * *",
      SB_TRUSTED_PROXIES: "172.16.0.0/12,100.64.0.0/10, ::1, fd00::/8, loopback, 192.168.1.10",
    });
    expect(c.trustedProxies).toHaveLength(6);
    expect(c.backup.cron).toBe("*/5 * * * *");
  });

  describe("auth settings", () => {
    it("requires SB_SECRET_KEY of at least 32 characters and never prints it", () => {
      const { SB_SECRET_KEY: _k, ...noKey } = base;
      expect(() => loadConfig(noKey)).toThrow(/SB_SECRET_KEY/);
      expect(() => loadConfig({ ...base, SB_SECRET_KEY: "x".repeat(31) })).toThrow(/32 characters/);
      const c = loadConfig({ ...base, SB_SECRET_KEY: "x".repeat(32) });
      expect(c.secretKey).toBe("x".repeat(32));
      expect(JSON.stringify(redactConfig(c))).not.toContain("xxxxxxxx");
    });

    it("applies defaults", () => {
      expect(loadConfig(base).auth).toEqual({
        requireTotp: "admins",
        sessionIdleDays: 30,
        sessionMaxDays: 90,
        inviteDefaultHours: 72,
        cookieSecure: false,
        auditRetentionDays: 180,
      });
    });

    it("parses overrides and validates them", () => {
      const c = loadConfig({
        ...base,
        SB_REQUIRE_TOTP: "all",
        SB_SESSION_IDLE_DAYS: "7",
        SB_SESSION_MAX_DAYS: "14",
        SB_INVITE_DEFAULT_HOURS: "1",
        SB_AUDIT_RETENTION_DAYS: "30",
      });
      expect(c.auth).toMatchObject({
        requireTotp: "all",
        sessionIdleDays: 7,
        sessionMaxDays: 14,
        inviteDefaultHours: 1,
        auditRetentionDays: 30,
      });
      expect(() => loadConfig({ ...base, SB_REQUIRE_TOTP: "sometimes" })).toThrow(ConfigError);
      expect(() => loadConfig({ ...base, SB_SESSION_IDLE_DAYS: "0" })).toThrow(ConfigError);
      expect(loadConfig({ ...base, SB_SESSION_IDLE_DAYS: "100" }).warnings.join()).toContain(
        "SB_SESSION_MAX_DAYS",
      );
    });

    it("SB_COOKIE_SECURE defaults from the public URL scheme and can be overridden", () => {
      const secure = (extra: Record<string, string>) =>
        loadConfig({ ...base, ...extra }).auth.cookieSecure;
      expect(secure({ SB_PUBLIC_URL: "https://sb.example.com" })).toBe(true);
      expect(secure({ SB_PUBLIC_URL: "http://localhost:8080" })).toBe(false);
      expect(secure({})).toBe(false);
      expect(secure({ SB_PUBLIC_URL: "https://sb.example.com", SB_COOKIE_SECURE: "false" })).toBe(
        false,
      );
      expect(secure({ SB_COOKIE_SECURE: "true" })).toBe(true);
      expect(() => loadConfig({ ...base, SB_COOKIE_SECURE: "maybe" })).toThrow(ConfigError);
    });
  });
});

describe("virtual-hosted SB_S3_BUCKET", () => {
  const vh = {
    SB_S3_ACCESS_KEY_ID: "AKID",
    SB_S3_SECRET_ACCESS_KEY: "SECRET",
    SB_SECRET_KEY: base.SB_SECRET_KEY,
    SB_PUBLIC_URL: base.SB_PUBLIC_URL,
  };

  it("derives bucket, region and endpoint from a virtual-hosted address", () => {
    const c = loadConfig({ ...vh, SB_S3_BUCKET: "media.us-southeast-1.objects.example.com" });
    expect(c.s3.bucket).toBe("media");
    expect(c.s3.region).toBe("us-southeast-1");
    expect(c.s3.endpoint).toBe("https://us-southeast-1.objects.example.com");
    expect(c.s3.forcePathStyle).toBe(false);
    expect(c.warnings.join()).toContain("virtual-hosted");
  });

  it("accepts https:// and a trailing slash", () => {
    const c = loadConfig({ ...vh, SB_S3_BUCKET: "https://media.us-east-1.objects.example.com/" });
    expect(c.s3).toMatchObject({
      bucket: "media",
      region: "us-east-1",
      endpoint: "https://us-east-1.objects.example.com",
    });
  });

  it("handles AWS-style hosts with an s3 label", () => {
    const c = loadConfig({ ...vh, SB_S3_BUCKET: "media.s3.eu-west-1.amazonaws.com" });
    expect(c.s3).toMatchObject({
      bucket: "media",
      region: "eu-west-1",
      endpoint: "https://s3.eu-west-1.amazonaws.com",
    });
  });

  it("keeps explicit SB_S3_* settings authoritative", () => {
    const withEndpoint = loadConfig({
      ...vh,
      SB_S3_BUCKET: "my.dotted.bucket",
      SB_S3_ENDPOINT: "http://localhost:9000",
    });
    expect(withEndpoint.s3.bucket).toBe("my.dotted.bucket");
    expect(withEndpoint.s3.endpoint).toBe("http://localhost:9000");
    expect(withEndpoint.warnings).toEqual([]);

    const withRegion = loadConfig({
      ...vh,
      SB_S3_BUCKET: "media.us-east-1.objects.example.com",
      SB_S3_REGION: "custom-1",
    });
    expect(withRegion.s3.region).toBe("custom-1");
    expect(withRegion.s3.endpoint).toBe("https://us-east-1.objects.example.com");
  });

  it("leaves plain names alone and still requires an endpoint", () => {
    expect(() => loadConfig({ ...vh, SB_S3_BUCKET: "media" })).toThrow(ConfigError);
    expect(() => loadConfig({ ...vh, SB_S3_BUCKET: "my.bucket" })).toThrow(/SB_S3_ENDPOINT/);
  });
});
