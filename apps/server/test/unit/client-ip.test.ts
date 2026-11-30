import { describe, expect, it } from "vitest";
import { clientIp } from "../../src/http/client-ip.js";
import { buildServer } from "../../src/http/server.js";
import { createSilentLogger } from "../../src/lib/logger.js";
import { createMetrics } from "../../src/metrics.js";

function make(opts: { header?: string; trustedProxies?: string[] }) {
  const app = buildServer({
    logger: createSilentLogger(),
    metrics: createMetrics({ version: "t", dbPath: "/nonexistent" }),
    readiness: async () => ({ status: "ok", checks: {} as never }),
    version: "t",
    clientIpHeader: opts.header,
    trustedProxies: opts.trustedProxies,
  });
  app.get("/ip", async (req) => ({ ip: clientIp(req), fastify: req.ip }));
  return app;
}

const get = async (
  app: ReturnType<typeof make>,
  remoteAddress: string,
  headers: Record<string, string> = {},
) => (await app.inject({ url: "/ip", remoteAddress, headers })).json();

describe("clientIp", () => {
  const cfg = { header: "CF-Connecting-IP", trustedProxies: ["10.0.0.0/8"] };

  it("uses the header when the direct peer is a trusted proxy", async () => {
    const app = make(cfg);
    expect((await get(app, "10.1.2.3", { "cf-connecting-ip": "203.0.113.9" })).ip).toBe(
      "203.0.113.9",
    );
    expect((await get(app, "::ffff:10.1.2.3", { "cf-connecting-ip": "2001:db8::1" })).ip).toBe(
      "2001:db8::1",
    );
  });

  it("ignores a spoofed header from an untrusted peer", async () => {
    const app = make(cfg);
    const body = await get(app, "198.51.100.7", { "cf-connecting-ip": "1.2.3.4" });
    expect(body.ip).toBe("198.51.100.7");
  });

  it("falls back to request.ip without the header or with an invalid value", async () => {
    const app = make(cfg);
    expect((await get(app, "10.1.2.3")).ip).toBe("10.1.2.3");
    expect((await get(app, "10.1.2.3", { "cf-connecting-ip": "not-an-ip" })).ip).toBe("10.1.2.3");
  });

  it("ignores the header when no header is configured, or no proxies are trusted", async () => {
    const a = make({ trustedProxies: ["10.0.0.0/8"] });
    expect((await get(a, "10.1.2.3", { "cf-connecting-ip": "203.0.113.9" })).ip).toBe("10.1.2.3");
    const b = make({ header: "cf-connecting-ip" });
    expect((await get(b, "10.1.2.3", { "cf-connecting-ip": "203.0.113.9" })).ip).toBe("10.1.2.3");
  });

  describe("x-forwarded-for (Cloudflare -> Traefik rule)", () => {
    const xff = { header: "X-Forwarded-For", trustedProxies: ["10.0.0.0/8"] };
    const ip = async (value: string | undefined, peer = "10.1.2.3") =>
      (await get(make(xff), peer, value === undefined ? {} : { "x-forwarded-for": value })).ip;

    it("takes the only entry when there is one", async () => {
      expect(await ip("203.0.113.9")).toBe("203.0.113.9");
    });

    it("takes the second-to-last of two", async () => {
      expect(await ip("203.0.113.9, 172.70.1.1")).toBe("203.0.113.9");
    });

    it("takes the second-to-last of three or more, ignoring what a client forged at the front", async () => {
      expect(await ip("6.6.6.6, 203.0.113.9, 172.70.1.1")).toBe("203.0.113.9");
      expect(await ip("1.1.1.1,2.2.2.2,3.3.3.3,4.4.4.4")).toBe("3.3.3.3");
    });

    it("trims and ignores empty entries", async () => {
      expect(await ip(" , 203.0.113.9 ,, 172.70.1.1 , ")).toBe("203.0.113.9");
    });

    it("falls back to the peer when the chosen entry is not an IP", async () => {
      expect(await ip("garbage")).toBe("10.1.2.3");
      expect(await ip("garbage, 172.70.1.1")).toBe("10.1.2.3");
      expect(await ip("6.6.6.6, garbage, 172.70.1.1")).toBe("10.1.2.3");
      expect(await ip("203.0.113.9, garbage")).toBe("203.0.113.9"); // second-to-last is valid
      expect(await ip(",")).toBe("10.1.2.3");
      expect(await ip(undefined)).toBe("10.1.2.3");
    });

    it("handles IPv6", async () => {
      expect(await ip("2001:db8::1")).toBe("2001:db8::1");
      expect(await ip("2001:db8::7, 2606:4700::1")).toBe("2001:db8::7");
      expect(await ip("2001:db8::7, 2606:4700::1", "::ffff:10.1.2.3")).toBe("2001:db8::7");
    });

    it("ignores the header from an untrusted peer", async () => {
      expect(await ip("1.2.3.4", "198.51.100.7")).toBe("198.51.100.7");
      expect(await ip("1.2.3.4, 5.6.7.8", "198.51.100.7")).toBe("198.51.100.7");
    });
  });

  it("supports named ranges like uniquelocal", async () => {
    const app = make({ header: "x-real-ip", trustedProxies: ["uniquelocal"] });
    expect((await get(app, "192.168.1.5", { "x-real-ip": "203.0.113.9" })).ip).toBe("203.0.113.9");
    expect((await get(app, "8.8.8.8", { "x-real-ip": "203.0.113.9" })).ip).toBe("8.8.8.8");
  });
});
