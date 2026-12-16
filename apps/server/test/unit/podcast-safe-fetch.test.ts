import { Readable } from "node:stream";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createSafeFetch,
  FetchError,
  type FetchObserver,
  type ResolvedAddress,
  readAll,
  type Transport,
  type TransportRequest,
  type TransportResponse,
} from "../../src/podcasts/safe-fetch.js";
import { parseAllowList } from "../../src/podcasts/ssrf.js";

type Reply = Partial<TransportResponse> & { body?: Readable };
const reply = (
  status: number,
  headers: Record<string, string>,
  body: Buffer | string = "",
): Reply => ({
  status,
  headers,
  body: Readable.from([Buffer.from(body)]),
});

interface Rig {
  calls: TransportRequest[];
  lookups: string[];
  blocked: string[];
  fetch: ReturnType<typeof createSafeFetch>;
}

function rig(opts: {
  routes: (req: TransportRequest, n: number) => Reply | Promise<Reply>;
  dns?: (host: string, n: number) => ResolvedAddress[];
  allow?: string;
}): Rig {
  const calls: TransportRequest[] = [];
  const lookups: string[] = [];
  const blocked: string[] = [];
  const transport: Transport = async (req) => {
    calls.push(req);
    const r = await opts.routes(req, calls.length);
    return { status: r.status ?? 200, headers: r.headers ?? {}, body: r.body ?? Readable.from([]) };
  };
  const observer: FetchObserver = {
    fetch: () => undefined,
    bytes: () => undefined,
    blocked: (s) => blocked.push(s),
  };
  const f = createSafeFetch({
    userAgent: "SoundBucket/test",
    allow: opts.allow ? parseAllowList(opts.allow).list : undefined,
    resolver: async (host) => {
      lookups.push(host);
      return opts.dns?.(host, lookups.length) ?? [{ address: "93.184.216.34", family: 4 }];
    },
    transport,
    observer,
  });
  return { calls, lookups, blocked, fetch: f };
}

afterEach(() => vi.useRealTimers());

describe("safeFetch: address pinning and policy", () => {
  it("connects to the validated address with the original name as Host and SNI", async () => {
    const r = rig({ routes: () => reply(200, {}, "ok") });
    const res = await r.fetch({
      url: "https://feeds.example.com/a.xml?token=s3cret",
      purpose: "poll",
    });
    expect((await readAll(res)).toString()).toBe("ok");
    expect(r.calls).toHaveLength(1);
    expect(r.calls[0]).toMatchObject({
      address: "93.184.216.34",
      port: 443,
      hostHeader: "feeds.example.com",
      servername: "feeds.example.com",
      path: "/a.xml?token=s3cret",
      method: "GET",
    });
    expect(r.calls[0]?.headers["user-agent"]).toBe("SoundBucket/test");
  });

  it("connects to the first validated address even if a second resolution would differ (rebinding)", async () => {
    // A flipping resolver: public first, loopback second. The fetch resolves once and pins.
    const r = rig({
      routes: () => reply(200, {}, "x"),
      dns: (_h, n) => [{ address: n === 1 ? "93.184.216.34" : "127.0.0.1", family: 4 }],
    });
    await readAll(await r.fetch({ url: "http://rebind.example.com/a", purpose: "poll" }));
    expect(r.lookups).toHaveLength(1);
    expect(r.calls.map((c) => c.address)).toEqual(["93.184.216.34"]);
  });

  it("refuses a name that resolves privately, and a mixed answer, before connecting", async () => {
    const priv = rig({
      routes: () => reply(200, {}),
      dns: () => [{ address: "10.0.0.5", family: 4 }],
    });
    await expect(
      priv.fetch({ url: "http://a.example.com/", purpose: "poll" }),
    ).rejects.toMatchObject({
      code: "blocked_address",
    });
    expect(priv.calls).toHaveLength(0);
    expect(priv.blocked).toEqual(["dns"]);

    const mixed = rig({
      routes: () => reply(200, {}),
      dns: () => [
        { address: "93.184.216.34", family: 4 },
        { address: "169.254.169.254", family: 4 },
      ],
    });
    await expect(
      mixed.fetch({ url: "http://b.example.com/", purpose: "poll" }),
    ).rejects.toMatchObject({
      code: "blocked_address",
    });
    expect(mixed.calls).toHaveLength(0);
  });

  it("refuses blocked URLs, schemes and ports without any lookup or connection", async () => {
    const r = rig({ routes: () => reply(200, {}) });
    for (const url of [
      "http://127.0.0.1/",
      "http://localhost/",
      "http://[::1]/",
      "file:///etc/passwd",
      "ftp://example.com/",
      "http://example.com:8080/",
      "http://2130706433/",
    ]) {
      await expect(r.fetch({ url, purpose: "poll" }), url).rejects.toMatchObject({
        code: "blocked_url",
      });
    }
    expect(r.calls).toHaveLength(0);
    expect(r.lookups).toHaveLength(0);
    expect(r.blocked).toContain("port");
  });

  it("an allow-listed host skips the address check", async () => {
    const r = rig({
      routes: () => reply(200, {}, "hi"),
      dns: () => [{ address: "127.0.0.1", family: 4 }],
      allow: "feeds.lan",
    });
    await readAll(await r.fetch({ url: "http://feeds.lan:9000/f", purpose: "poll" }));
    expect(r.calls[0]).toMatchObject({ address: "127.0.0.1", port: 9000 });
  });
});

describe("safeFetch: address entries do not exempt other hostnames", () => {
  it("an unlisted name resolving into an allow-listed CIDR is still blocked", async () => {
    const r = rig({
      routes: () => reply(200, {}, "hi"),
      dns: () => [{ address: "10.1.2.3", family: 4 }],
      allow: "10.1.0.0/16",
    });
    await expect(
      r.fetch({ url: "https://evil.example.com/f", purpose: "poll" }),
    ).rejects.toMatchObject({ code: "blocked_address" });
    expect(r.calls).toHaveLength(0);
  });
  it("the IP literal itself, on a web port, is allowed", async () => {
    const r = rig({ routes: () => reply(200, {}, "hi"), allow: "10.1.0.0/16" });
    await readAll(await r.fetch({ url: "http://10.1.2.3/f", purpose: "poll" }));
    expect(r.calls[0]).toMatchObject({ address: "10.1.2.3", port: 80 });
  });
});

describe("safeFetch: redirects", () => {
  const to = (location: string) => reply(302, { location });

  it("follows hops, re-checking each, and resolves relative locations", async () => {
    const r = rig({
      routes: (_req, n) => {
        if (n === 1) return to("/second");
        if (n === 2) return to("https://other.example.org/third");
        return reply(200, {}, "done");
      },
    });
    const res = await r.fetch({ url: "https://a.example.com/first", purpose: "poll" });
    expect((await readAll(res)).toString()).toBe("done");
    expect(r.calls.map((c) => c.hostHeader + c.path)).toEqual([
      "a.example.com/first",
      "a.example.com/second",
      "other.example.org/third",
    ]);
    expect(res.redirects).toBe(2);
    expect(r.lookups).toEqual(["a.example.com", "a.example.com", "other.example.org"]);
  });

  it("refuses a redirect to loopback, metadata, a bad scheme or a private resolution", async () => {
    for (const target of [
      "http://127.0.0.1:9000/",
      "http://localhost:9000/",
      "http://169.254.169.254/latest/meta-data/",
      "file:///etc/passwd",
      "http://[fd00:ec2::254]/",
    ]) {
      const r = rig({ routes: () => to(target) });
      await expect(
        r.fetch({ url: "https://a.example.com/", purpose: "poll" }),
        target,
      ).rejects.toMatchObject({
        code: "blocked_url",
      });
      expect(r.calls).toHaveLength(1); // only the public first hop was connected
    }
    const r = rig({
      routes: () => to("http://sneaky.example.org/"),
      dns: (h) => [
        { address: h === "sneaky.example.org" ? "192.168.1.1" : "93.184.216.34", family: 4 },
      ],
    });
    await expect(r.fetch({ url: "https://a.example.com/", purpose: "poll" })).rejects.toMatchObject(
      {
        code: "blocked_address",
      },
    );
    expect(r.blocked).toContain("redirect");
  });

  it("stops after five redirects", async () => {
    const r = rig({ routes: (_q, n) => to(`/hop${n}`) });
    await expect(r.fetch({ url: "https://a.example.com/", purpose: "poll" })).rejects.toMatchObject(
      {
        code: "too_many_redirects",
      },
    );
    expect(r.calls).toHaveLength(6);
  });

  it("allows https to http hops and reports a permanent move on the first hop only", async () => {
    const r = rig({
      routes: (_q, n) =>
        n === 1
          ? reply(301, { location: "http://new.example.com/feed" })
          : n === 2
            ? reply(302, { location: "http://third.example.com/feed" })
            : reply(200, {}, "k"),
    });
    const res = await r.fetch({ url: "https://old.example.com/feed", purpose: "poll" });
    expect(res.firstHop).toEqual({ status: 301, url: "http://new.example.com/feed" });
    await readAll(res);
    const only302 = rig({
      routes: (_q, n) => (n === 1 ? reply(302, { location: "/b" }) : reply(200, {}, "k")),
    });
    expect(
      (await only302.fetch({ url: "https://a.example.com/a", purpose: "poll" })).firstHop,
    ).toBeNull();
  });

  it("sends no cookies, Referer or Authorization, only whitelisted headers", async () => {
    const r = rig({
      routes: (_q, n) => (n === 1 ? to("/two") : reply(200, {}, "k")),
    });
    await readAll(
      await r.fetch({
        url: "https://a.example.com/one",
        purpose: "poll",
        headers: { "if-none-match": '"abc"', range: "bytes=0-9" },
      }),
    );
    for (const c of r.calls) {
      expect(Object.keys(c.headers).sort()).toEqual(
        ["accept", "accept-encoding", "connection", "if-none-match", "range", "user-agent"].sort(),
      );
      for (const bad of ["cookie", "referer", "authorization"])
        expect(c.headers[bad]).toBeUndefined();
    }
  });
});

describe("safeFetch: caps", () => {
  it("aborts a body larger than the cap with a truthful Content-Length before reading", async () => {
    const r = rig({ routes: () => reply(200, { "content-length": "100" }, Buffer.alloc(100)) });
    await expect(
      r.fetch({ url: "https://a.example.com/", purpose: "poll", maxBytes: 50 }),
    ).rejects.toMatchObject({ code: "too_large" });
  });

  it("aborts mid-stream when Content-Length lies", async () => {
    const r = rig({
      routes: () => ({
        status: 200,
        headers: { "content-length": "10" },
        body: Readable.from([Buffer.alloc(40), Buffer.alloc(40)]),
      }),
    });
    const res = await r.fetch({ url: "https://a.example.com/", purpose: "poll", maxBytes: 50 });
    await expect(readAll(res)).rejects.toMatchObject({ code: "too_large" });
  });

  it("aborts a body with no Content-Length at the cap", async () => {
    const r = rig({
      routes: () => ({
        status: 200,
        headers: {},
        body: Readable.from([Buffer.alloc(30), Buffer.alloc(30)]),
      }),
    });
    const res = await r.fetch({ url: "https://a.example.com/", purpose: "poll", maxBytes: 50 });
    await expect(readAll(res)).rejects.toMatchObject({ code: "too_large" });
  });

  it("caps the decoded size of a gzip bomb, not the compressed size", async () => {
    const bomb = gzipSync(Buffer.alloc(5_000_000, 0x61));
    expect(bomb.length).toBeLessThan(20_000);
    const r = rig({ routes: () => reply(200, { "content-encoding": "gzip" }, bomb) });
    const res = await r.fetch({
      url: "https://a.example.com/",
      purpose: "poll",
      maxBytes: 100_000,
    });
    await expect(readAll(res)).rejects.toMatchObject({ code: "too_large" });
  });

  it("decodes gzip within the cap and rejects an unknown Content-Encoding", async () => {
    const r = rig({
      routes: () => reply(200, { "content-encoding": "gzip" }, gzipSync("hello feed")),
    });
    expect(
      (await readAll(await r.fetch({ url: "https://a.example.com/", purpose: "poll" }))).toString(),
    ).toBe("hello feed");
    const odd = rig({ routes: () => reply(200, { "content-encoding": "br" }, "x") });
    await expect(
      odd.fetch({ url: "https://a.example.com/", purpose: "poll" }),
    ).rejects.toMatchObject({
      code: "bad_encoding",
    });
    // Media is fetched as identity: a compressed answer is refused.
    const media = rig({ routes: () => reply(200, { "content-encoding": "gzip" }, gzipSync("x")) });
    await expect(
      media.fetch({ url: "https://a.example.com/a.mp3", purpose: "play", decode: false }),
    ).rejects.toMatchObject({ code: "bad_encoding" });
    expect(media.calls[0]?.headers["accept-encoding"]).toBe("identity");
  });

  it("treats a body shorter than Content-Length as a failure, never as complete", async () => {
    const r = rig({ routes: () => reply(200, { "content-length": "100" }, Buffer.alloc(40)) });
    const res = await r.fetch({ url: "https://a.example.com/", purpose: "play", decode: false });
    await expect(readAll(res)).rejects.toBeInstanceOf(FetchError);
  });

  it("surfaces a premature close of the upstream as an error", async () => {
    const body = new Readable({ read() {} });
    const r = rig({ routes: () => ({ status: 200, headers: {}, body }) });
    const res = await r.fetch({ url: "https://a.example.com/", purpose: "play", decode: false });
    const done = readAll(res);
    body.push(Buffer.alloc(10));
    setImmediate(() => body.destroy());
    await expect(done).rejects.toBeInstanceOf(FetchError);
  });

  it("returns 4xx and 5xx statuses to the caller with an empty body", async () => {
    const r = rig({ routes: () => reply(404, {}, "secret upstream text") });
    const res = await r.fetch({ url: "https://a.example.com/", purpose: "play" });
    expect(res.status).toBe(404);
    expect((await readAll(res)).length).toBe(0);
  });
});

describe("safeFetch: timeouts", () => {
  it("times out DNS resolution", async () => {
    vi.useFakeTimers();
    const f = createSafeFetch({
      userAgent: "t",
      resolver: () => new Promise(() => undefined),
      transport: async () => reply(200, {}) as TransportResponse,
    });
    const p = f({ url: "https://a.example.com/", purpose: "poll" });
    const assertion = expect(p).rejects.toMatchObject({ code: "timeout" });
    await vi.advanceTimersByTimeAsync(10_001);
    await assertion;
  });

  it("times out waiting for response headers (15 s)", async () => {
    vi.useFakeTimers();
    const f = createSafeFetch({
      userAgent: "t",
      resolver: async () => [{ address: "93.184.216.34", family: 4 }],
      transport: () => new Promise(() => undefined),
    });
    const p = f({ url: "https://a.example.com/", purpose: "poll" });
    const assertion = expect(p).rejects.toMatchObject({ code: "timeout" });
    await vi.advanceTimersByTimeAsync(15_001);
    await assertion;
  });

  it("times out an idle body (30 s) and a body that outlasts the total timeout", async () => {
    vi.useFakeTimers();
    const mk = (total?: number) => {
      const body = new Readable({ read() {} });
      const f = createSafeFetch({
        userAgent: "t",
        resolver: async () => [{ address: "93.184.216.34", family: 4 }],
        transport: async () => ({ status: 200, headers: {}, body }),
      });
      return f({
        url: "https://a.example.com/",
        purpose: "poll",
        totalTimeoutMs: total,
        decode: false,
      });
    };
    const idle = await mk();
    const idleDone = expect(readAll(idle)).rejects.toMatchObject({ code: "timeout" });
    await vi.advanceTimersByTimeAsync(30_001);
    await idleDone;

    const slow = await mk(30_000);
    const slowDone = expect(readAll(slow)).rejects.toMatchObject({ code: "timeout" });
    await vi.advanceTimersByTimeAsync(30_001);
    await slowDone;
  });
});

describe("safeFetch: errors carry no secrets", () => {
  it("never puts the query string or the address in an error", async () => {
    const cases: { run: () => Promise<unknown> }[] = [
      {
        run: () =>
          rig({
            routes: () => reply(200, {}),
            dns: () => [{ address: "10.9.8.7", family: 4 }],
          }).fetch({ url: "http://p.example.com/x?token=TOPSECRET", purpose: "poll" }),
      },
      {
        run: () =>
          rig({
            routes: () => reply(302, { location: "http://127.0.0.1:9/?token=TOPSECRET" }),
          }).fetch({
            url: "https://p.example.com/x?token=TOPSECRET",
            purpose: "poll",
          }),
      },
      {
        run: () =>
          rig({ routes: () => reply(200, {}) }).fetch({
            url: "http://127.0.0.1:9000/x?token=TOPSECRET",
            purpose: "poll",
          }),
      },
    ];
    for (const c of cases) {
      const err = (await c.run().catch((e: unknown) => e)) as FetchError;
      expect(err).toBeInstanceOf(FetchError);
      const text = `${err.message} ${err.host} ${err.stack ?? ""}`;
      expect(text).not.toContain("TOPSECRET");
      expect(text).not.toMatch(/10\.9\.8\.7|127\.0\.0\.1|169\.254/);
    }
  });

  it("maps transport failures to codes without echoing the system message", async () => {
    const f = createSafeFetch({
      userAgent: "t",
      resolver: async () => [{ address: "93.184.216.34", family: 4 }],
      transport: async () => {
        throw Object.assign(new Error("connect ECONNREFUSED 93.184.216.34:443"), {
          code: "ECONNREFUSED",
        });
      },
    });
    const err = (await f({ url: "https://p.example.com/", purpose: "poll" }).catch(
      (e) => e,
    )) as FetchError;
    expect(err.code).toBe("connect_failed");
    expect(err.message).not.toContain("93.184.216.34");
    const dns = createSafeFetch({
      userAgent: "t",
      resolver: async () => {
        throw Object.assign(new Error("getaddrinfo ENOTFOUND p.example.com"), {
          code: "ENOTFOUND",
        });
      },
    });
    expect(
      (
        (await dns({ url: "https://p.example.com/", purpose: "poll" }).catch(
          (e) => e,
        )) as FetchError
      ).code,
    ).toBe("dns_failed");
  });
});
