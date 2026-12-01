import { CreateMultipartUploadCommand, DeleteObjectCommand } from "@aws-sdk/client-s3";
import { describe, expect, it } from "vitest";
import { ConfigError, loadConfig, redactConfig } from "../../src/config.js";
import { createStorage } from "../../src/runtime.js";
import { S3StoreRegistry } from "../../src/storage/registry.js";
import { createS3Client } from "../../src/storage/s3.js";
import {
  type WriteScopeResolver,
  WriteScopeViolationError,
} from "../../src/storage/write-scope.js";

const base = {
  SB_S3_ENDPOINT: "http://127.0.0.1:9",
  SB_S3_BUCKET: "media-bucket",
  SB_S3_ACCESS_KEY_ID: "MEDIAID",
  SB_S3_SECRET_ACCESS_KEY: "MEDIASECRET",
  SB_SECRET_KEY: "insecure-test-key-do-not-use-in-prod-0123456789",
  SB_PUBLIC_URL: "http://localhost:8080",
};
const sep = {
  ...base,
  SB_USER_LIBRARY_PREFIX: "users/",
  SB_USER_LIBRARY_BUCKET: "member-bucket",
  SB_UPLOADS_S3_ACCESS_KEY_ID: "UPID",
  SB_UPLOADS_S3_SECRET_ACCESS_KEY: "UPSECRET",
};
const upSettings = () => {
  const s = loadConfig(sep).uploads.s3;
  if (!s) throw new Error("uploads.s3 expected");
  return s;
};

describe("SB_UPLOADS_S3_* config", () => {
  it("is absent by default and keeps the read-only warning", () => {
    const c = loadConfig({ ...base, SB_S3_READ_ONLY: "true", SB_USER_LIBRARY_PREFIX: "users/" });
    expect(c.uploads.s3).toBeUndefined();
    expect(c.warnings.join("\n")).toMatch(/user libraries are off while storage is read-only/);
  });

  it("builds a writable connection for the user-library bucket, defaulting to the media values", () => {
    const c = loadConfig({ ...sep, SB_S3_READ_ONLY: "true", SB_S3_REGION: "eu-1" });
    expect(c.uploads.s3).toMatchObject({
      endpoint: "http://127.0.0.1:9",
      region: "eu-1",
      bucket: "member-bucket",
      accessKeyId: "UPID",
      secretAccessKey: "UPSECRET",
      readOnly: false,
    });
    expect(c.warnings.join("\n")).not.toMatch(/user libraries are off/);
  });

  it("takes its own endpoint, region and path style", () => {
    const c = loadConfig({
      ...sep,
      SB_UPLOADS_S3_ENDPOINT: "https://objects.example.com",
      SB_UPLOADS_S3_REGION: "r2",
      SB_UPLOADS_S3_FORCE_PATH_STYLE: "true",
    });
    expect(c.uploads.s3).toMatchObject({
      endpoint: "https://objects.example.com",
      region: "r2",
      forcePathStyle: true,
    });
  });

  it("key and secret must be set together", () => {
    for (const drop of ["SB_UPLOADS_S3_ACCESS_KEY_ID", "SB_UPLOADS_S3_SECRET_ACCESS_KEY"]) {
      expect(() => loadConfig({ ...sep, [drop]: "" })).toThrow(/set both or neither/);
    }
  });

  it("an endpoint without keys is an error", () => {
    expect(() =>
      loadConfig({ ...base, SB_UPLOADS_S3_ENDPOINT: "https://objects.example.com" }),
    ).toThrow(/SB_UPLOADS_S3_ENDPOINT: needs/);
    expect(() => loadConfig({ ...base, SB_UPLOADS_S3_ENDPOINT: "nope" })).toThrow(ConfigError);
  });

  it("region or path style without keys is ignored with a warning", () => {
    const c = loadConfig({ ...base, SB_UPLOADS_S3_REGION: "x" });
    expect(c.uploads.s3).toBeUndefined();
    expect(c.warnings.join()).toContain("SB_UPLOADS_S3_REGION");
  });

  it("needs a user-library bucket that differs from the media bucket", () => {
    const { SB_USER_LIBRARY_BUCKET: _b, ...noBucket } = sep;
    expect(() => loadConfig(noBucket)).toThrow(/needs SB_USER_LIBRARY_BUCKET/);
    expect(() => loadConfig({ ...sep, SB_USER_LIBRARY_BUCKET: "media-bucket" })).toThrow(
      /must differ from the media bucket/,
    );
  });

  it("keeps the upload keys out of the config dump", () => {
    const text = JSON.stringify(redactConfig(loadConfig(sep)));
    expect(text).not.toContain("UPID");
    expect(text).not.toContain("UPSECRET");
    expect(text).toContain("member-bucket");
  });
});

describe("registry per-bucket override and createStorage", () => {
  const scope: WriteScopeResolver = {
    isAllowedBucket: () => true,
    stagingPrefix: "incoming/",
    libraryPrefixes: () => ["users/"],
  };
  const make = (env: Record<string, string>, readOnly: boolean) =>
    createStorage(
      loadConfig({ ...env, ...(readOnly ? { SB_S3_READ_ONLY: "true" } : {}) }),
      undefined,
      { writeScope: scope },
    );

  it("S3StoreRegistry routes an overridden bucket to its own client and writability", () => {
    const own = createS3Client(upSettings(), { label: "uploads" });
    const shared = createS3Client(loadConfig(sep).s3, { label: "media" });
    const reg = new S3StoreRegistry({
      client: shared,
      mediaBucket: "media-bucket",
      readOnly: true,
      isAllowedBucket: () => true,
      bucketOverrides: new Map([["member-bucket", { client: own, readOnly: false }]]),
    });
    expect(reg.forBucket("member-bucket").readOnly).toBe(false);
    expect(reg.media.readOnly).toBe(true);
    expect(reg.forBucket("other-bucket").readOnly).toBe(true);
    expect(reg.forLibrary({ bucket: null }).readOnly).toBe(true);
  });

  it("with uploads.s3 both registries make the user-library bucket writable and media read-only", () => {
    const s = make(sep, true);
    for (const r of [s.registry, s.uploads]) {
      expect(r.forBucket("member-bucket").readOnly).toBe(false);
      expect(r.forBucket("media-bucket").readOnly).toBe(true);
      expect(r.media.readOnly).toBe(true);
    }
  });

  it("without uploads.s3 nothing changes: everything follows SB_S3_READ_ONLY", () => {
    const { SB_UPLOADS_S3_ACCESS_KEY_ID: _a, SB_UPLOADS_S3_SECRET_ACCESS_KEY: _s, ...plain } = sep;
    const ro = make(plain, true);
    expect(ro.uploads.forBucket("member-bucket").readOnly).toBe(true);
    expect(ro.registry.forBucket("member-bucket").readOnly).toBe(true);
    const rw = make(plain, false);
    expect(rw.uploads.forBucket("member-bucket").readOnly).toBe(false);
    expect(rw.uploads.media.readOnly).toBe(false);
  });

  it("the media bucket is refused through the uploads registry; the own client only allows its bucket", async () => {
    const s = make(sep, true);
    await expect(
      s.uploads.forBucket("media-bucket").createMultipart("incoming/u/f", "audio/mpeg"),
    ).rejects.toThrow(/read-only/);
    const client = createS3Client(upSettings(), {
      label: "uploads",
      writeScope: { ...scope, isAllowedBucket: (b) => b === "member-bucket" },
    });
    for (const cmd of [
      new CreateMultipartUploadCommand({ Bucket: "media-bucket", Key: "incoming/u/f" }),
      new DeleteObjectCommand({ Bucket: "media-bucket", Key: "incoming/u/f" }),
    ]) {
      await expect(client.send(cmd as never)).rejects.toThrow(WriteScopeViolationError);
    }
    // In scope: passes the guard, then fails on the unreachable endpoint (not a scope violation).
    const inScope = client.send(
      new CreateMultipartUploadCommand({ Bucket: "member-bucket", Key: "incoming/u/f" }) as never,
    );
    await expect(inScope).rejects.toThrow();
    await inScope.catch((e) => expect(e).not.toBeInstanceOf(WriteScopeViolationError));
  });
});
