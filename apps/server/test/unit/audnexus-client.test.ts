import { describe, expect, it } from "vitest";
import { createAudnexus } from "../../src/scan/audnexus.js";

const settings = { url: "https://audnexus.example.test", region: "us", userAgent: "t" };
const client = (fn: (url: URL, init?: RequestInit) => Response) =>
  createAudnexus(settings, (async (u: URL, init?: RequestInit) => fn(u, init)) as never);

describe("audnexus client", () => {
  it("returns the parsed body and never asks fetch to follow redirects", async () => {
    let redirect: string | undefined;
    const a = client((_u, init) => {
      redirect = init?.redirect;
      return Response.json({ title: "T" });
    });
    expect(await a.lookup("B000")).toEqual({ title: "T" });
    expect(redirect).toBe("manual");
  });

  it("follows one same-origin redirect but refuses one to another host", async () => {
    const same = client((u) =>
      u.pathname.startsWith("/books/")
        ? new Response(null, { status: 301, headers: { location: "/v2/b" } })
        : Response.json({ ok: 1 }),
    );
    expect(await same.lookup("B000")).toEqual({ ok: 1 });
    const other = client(
      () => new Response(null, { status: 302, headers: { location: "http://10.0.0.1/x" } }),
    );
    await expect(other.lookup("B000")).rejects.toThrow(/redirected elsewhere/);
  });

  it("refuses a body over 1 MB, declared or streamed", async () => {
    const declared = client(
      () => new Response("{}", { headers: { "content-length": String(5 * 1024 * 1024) } }),
    );
    await expect(declared.lookup("B000")).rejects.toThrow(/too large/);
    const streamed = client(() => new Response(JSON.stringify({ x: "a".repeat(2 * 1024 * 1024) })));
    await expect(streamed.lookup("B000")).rejects.toThrow(/too large/);
  });

  it("reports an HTTP error status", async () => {
    const a = client(() => new Response("no", { status: 404 }));
    await expect(a.lookup("B000")).rejects.toThrow(/HTTP 404/);
  });
});
