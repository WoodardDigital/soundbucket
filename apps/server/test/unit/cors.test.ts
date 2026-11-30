import { describe, expect, it } from "vitest";
import { analyzeCors, suggestedCorsConfig } from "../../src/storage/cors.js";

const origin = "https://sb.example.com";

describe("analyzeCors", () => {
  it("handles missing config and origin", () => {
    expect(analyzeCors(null, origin)).toMatchObject({
      playback: true,
      download: false,
      upload: false,
    });
    expect(analyzeCors(null, origin).problems).toHaveLength(1);
    const r = analyzeCors([], undefined);
    expect(r.playback).toBe(true);
    expect(r.problems[0]).toContain("SB_PUBLIC_URL");
  });

  it("flags non-matching origin", () => {
    const r = analyzeCors([{ AllowedOrigins: ["https://other"], AllowedMethods: ["GET"] }], origin);
    expect(r.download).toBe(false);
    expect(r.problems[0]).toContain(origin);
  });

  it("accepts the suggested config", () => {
    const r = analyzeCors(suggestedCorsConfig(origin).CORSRules, origin);
    expect(r).toEqual({ playback: true, download: true, upload: true, problems: [] });
  });

  it("download needs GET+HEAD and Range", () => {
    const rule = {
      AllowedOrigins: ["*"],
      AllowedMethods: ["GET", "HEAD"],
      AllowedHeaders: ["Range"],
    };
    expect(analyzeCors([rule], origin).download).toBe(true);
    expect(analyzeCors([{ ...rule, AllowedMethods: ["GET"] }], origin).download).toBe(false);
    expect(analyzeCors([{ ...rule, AllowedHeaders: ["x-foo"] }], origin).download).toBe(false);
  });

  it("upload needs PUT, content-type and ETag exposed", () => {
    const rule = {
      AllowedOrigins: [origin],
      AllowedMethods: ["PUT"],
      AllowedHeaders: ["content-type"],
      ExposeHeaders: ["ETag"],
    };
    const ok = analyzeCors([rule], origin);
    expect(ok.upload).toBe(true);
    expect(ok.download).toBe(false);
    expect(analyzeCors([{ ...rule, ExposeHeaders: [] }], origin).upload).toBe(false);
    expect(analyzeCors([{ ...rule, AllowedMethods: ["GET"] }], origin).upload).toBe(false);
  });

  it("rules combine across entries", () => {
    const r = analyzeCors(
      [
        { AllowedOrigins: [origin], AllowedMethods: ["GET", "HEAD"], AllowedHeaders: ["*"] },
        {
          AllowedOrigins: ["*"],
          AllowedMethods: ["PUT"],
          AllowedHeaders: ["*"],
          ExposeHeaders: ["etag"],
        },
      ],
      origin,
    );
    expect(r).toMatchObject({ download: true, upload: true });
  });
});
