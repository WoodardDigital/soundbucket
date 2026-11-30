import { Readable } from "node:stream";
import { describe, expect, it } from "vitest";
import { ConfigError, loadConfig } from "../../src/config.js";
import {
  GOOGLE_HOSTS,
  type GoogleEndpoints,
  googleEndpointsFrom,
  googleFetchPolicy,
  PRODUCTION_ENDPOINTS,
} from "../../src/google/endpoints.js";
import {
  createSafeFetch,
  FetchError,
  type Transport,
  type TransportRequest,
} from "../../src/podcasts/safe-fetch.js";

const base = {
  SB_S3_ENDPOINT: "http://localhost:9000",
  SB_S3_BUCKET: "media",
  SB_S3_ACCESS_KEY_ID: "AKID",
  SB_S3_SECRET_ACCESS_KEY: "SECRET",
  SB_SECRET_KEY: "insecure-test-key-do-not-use-in-prod-0123456789",
  SB_PUBLIC_URL: "https://sb.example.test",
};

const fake = {
  SB_GOOGLE_AUTH_URL: "https://10.0.0.42:8443/google/o/oauth2/v2/auth",
  SB_GOOGLE_TOKEN_URL: "https://fakes.testbed/google/token",
  SB_GOOGLE_REVOKE_URL: "https://fakes.testbed/google/revoke",
  SB_GOOGLE_DRIVE_API_URL: "https://fakes.testbed/google/drive/v3/",
  SB_GOOGLE_DRIVE_UPLOAD_URL: "https://fakes.testbed/google/upload/drive/v3",
};

/** A safe fetch with the endpoints' policy; every host resolves to `address`; nothing really connects. */
function policyFetch(endpoints: GoogleEndpoints, address: string) {
  const connections: TransportRequest[] = [];
  const transport: Transport = async (r) => {
    connections.push(r);
    return { status: 200, headers: {}, body: Readable.from([Buffer.from("{}")]) };
  };
  const fetch = createSafeFetch({
    ...googleFetchPolicy(endpoints),
    userAgent: "SoundBucket/test",
    transport,
    resolver: async () => [{ address, family: 4 }],
  });
  return { fetch, connections };
}

describe("SB_GOOGLE_* endpoint overrides (test bed only)", () => {
  it("defaults to the production endpoints and policy, unchanged", () => {
    const c = loadConfig(base);
    expect(c.drive.googleEndpoints).toBe(PRODUCTION_ENDPOINTS);
    expect(c.warnings.join()).not.toContain("Google endpoints");
    expect(PRODUCTION_ENDPOINTS.authUrl).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    expect(PRODUCTION_ENDPOINTS.tokenUrl).toBe("https://oauth2.googleapis.com/token");
    expect(PRODUCTION_ENDPOINTS.revokeUrl).toBe("https://oauth2.googleapis.com/revoke");
    expect(PRODUCTION_ENDPOINTS.driveApi).toBe("https://www.googleapis.com/drive/v3");
    expect(PRODUCTION_ENDPOINTS.driveUpload).toBe("https://www.googleapis.com/upload/drive/v3");
    expect([...PRODUCTION_ENDPOINTS.hosts]).toEqual([...GOOGLE_HOSTS]);
    expect(PRODUCTION_ENDPOINTS.privateHosts).toBeUndefined();
    const p = googleFetchPolicy(PRODUCTION_ENDPOINTS);
    expect(p.httpsOnly).toBe(true);
    expect(p.allow?.hostAllowed("oauth2.googleapis.com", 443)).toBe(false);
    expect(p.allow?.hostAllowed("fakes.testbed", 443)).toBe(false);
  });

  it("parses overrides, adds only the server-side hosts, and warns", () => {
    const c = loadConfig({ ...base, ...fake });
    const e = c.drive.googleEndpoints as GoogleEndpoints;
    expect(e.authUrl).toBe(fake.SB_GOOGLE_AUTH_URL);
    expect(e.tokenUrl).toBe(fake.SB_GOOGLE_TOKEN_URL);
    expect(e.driveApi).toBe("https://fakes.testbed/google/drive/v3");
    expect([...e.hosts].sort()).toEqual(["fakes.testbed", ...GOOGLE_HOSTS].sort());
    // The browser-only auth host is never fetched by the server, so it is not allowed.
    expect(e.hosts).not.toContain("10.0.0.42");
    expect(e.privateHosts).toBeUndefined();
    expect(c.warnings.join()).toContain("Google endpoints overridden (test bed only");
  });

  it("refuses anything but an absolute https URL", () => {
    for (const bad of [
      "http://fakes.testbed/google/token",
      "/google/token",
      "fakes.testbed/token",
      "https://user:pw@fakes.testbed/token",
      "https://fakes.testbed/token?x=1",
      "https://fakes.testbed/token#f",
      "ftp://fakes.testbed/token",
    ]) {
      expect(() => loadConfig({ ...base, SB_GOOGLE_TOKEN_URL: bad }), bad).toThrow(ConfigError);
    }
    expect(() => loadConfig({ ...base, SB_GOOGLE_ALLOW_PRIVATE: "true" })).toThrow(ConfigError);
  });

  it("without SB_GOOGLE_ALLOW_PRIVATE an override still refuses private addresses", async () => {
    const e = loadConfig({ ...base, ...fake }).drive.googleEndpoints as GoogleEndpoints;
    const p = policyFetch(e, "10.89.1.5");
    await expect(
      p.fetch({ url: `${e.tokenUrl}`, purpose: "drive", method: "POST" }),
    ).rejects.toBeInstanceOf(FetchError);
    expect(p.connections).toHaveLength(0);
    // A public address for the overriding host is fine (exact host allow-list).
    const ok = policyFetch(e, "93.184.216.34");
    await ok.fetch({ url: `${e.driveApi}/about`, purpose: "drive" });
    expect(ok.connections).toHaveLength(1);
  });

  it("with SB_GOOGLE_ALLOW_PRIVATE only the overriding hosts may resolve privately", async () => {
    const e = loadConfig({ ...base, ...fake, SB_GOOGLE_ALLOW_PRIVATE: "true" }).drive
      .googleEndpoints as GoogleEndpoints;
    expect(e.privateHosts).toEqual(["fakes.testbed:443"]);
    const p = policyFetch(e, "10.89.1.5");
    await p.fetch({ url: `${e.driveApi}/about`, purpose: "drive" });
    expect(p.connections).toHaveLength(1);
    // Real Google hosts keep every rule, and other hosts are still not on the host allow-list.
    for (const url of [
      "https://www.googleapis.com/drive/v3/about",
      "https://oauth2.googleapis.com/token",
      "https://other.testbed/x",
      "http://fakes.testbed/google/token",
      "https://fakes.testbed:8443/google/token",
    ]) {
      const q = policyFetch(e, "10.89.1.5");
      await expect(q.fetch({ url, purpose: "drive" }), url).rejects.toBeInstanceOf(FetchError);
      expect(q.connections, url).toHaveLength(0);
    }
  });

  it("never exempts a Google host, even when it is the override", () => {
    const e = googleEndpointsFrom({
      tokenUrl: "https://oauth2.googleapis.com/other-token",
      driveApi: "https://drive.googleapis.com/drive/v3",
      allowPrivate: true,
    });
    expect(e.privateHosts).toBeUndefined();
    const p = googleFetchPolicy(e);
    expect(p.allow?.hostAllowed("oauth2.googleapis.com", 443)).toBe(false);
    expect(p.allow?.hostAllowed("drive.googleapis.com", 443)).toBe(false);
  });

  it("a trailing dot or upper case does not sneak a Google host past the exemption check", () => {
    for (const driveApi of [
      "https://www.googleapis.com./drive/v3",
      "https://WWW.GOOGLEAPIS.COM../drive/v3",
      "https://drive.googleapis.com./drive/v3",
    ]) {
      const e = googleEndpointsFrom({ driveApi, allowPrivate: true });
      expect(e.privateHosts, driveApi).toBeUndefined();
      const p = googleFetchPolicy(e);
      expect(p.allow?.hostAllowed("www.googleapis.com", 443), driveApi).toBe(false);
      expect(p.allow?.hostAllowed("drive.googleapis.com", 443), driveApi).toBe(false);
    }
  });

  it("a private override host still gets https on 443 only, also on redirects", async () => {
    const e = loadConfig({ ...base, ...fake, SB_GOOGLE_ALLOW_PRIVATE: "true" }).drive
      .googleEndpoints as GoogleEndpoints;
    const connections: TransportRequest[] = [];
    const transport: Transport = async (r) => {
      connections.push(r);
      return {
        status: 302,
        headers: { location: "http://fakes.testbed:443/evil" },
        body: Readable.from([]),
      };
    };
    const fetch = createSafeFetch({
      ...googleFetchPolicy(e),
      userAgent: "SoundBucket/test",
      transport,
      resolver: async () => [{ address: "10.89.1.5", family: 4 }],
    });
    await expect(
      fetch({
        url: `${e.driveApi}/about`,
        purpose: "drive",
        extraHeaders: { authorization: "Bearer x" },
      }),
    ).rejects.toBeInstanceOf(FetchError);
    expect(connections).toHaveLength(1); // the first hop only; the http redirect is never followed
  });
});
