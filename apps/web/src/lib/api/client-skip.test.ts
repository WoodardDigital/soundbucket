import { afterEach, describe, expect, it, vi } from "vitest";
import { api, request } from "./client";

afterEach(() => vi.unstubAllGlobals());

const body = { fileId: "f1", durationMs: 1000, segments: [] };

describe("episodeSegments", () => {
  it("sends If-None-Match, reports the ETag and parses the response", async () => {
    const fetchMock = vi.fn(
      async () => new Response(JSON.stringify(body), { status: 200, headers: { ETag: '"abc"' } }),
    );
    vi.stubGlobal("fetch", fetchMock);
    let tag: string | null = null;
    const r = await api.episodeSegments("e 1", { etag: '"old"', onEtag: (t) => (tag = t) });
    expect(r).toEqual(body);
    expect(tag).toBe('"abc"');
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/api/episodes/e%201/segments");
    expect((init.headers as Record<string, string>)["If-None-Match"]).toBe('"old"');
  });

  it("resolves null on 304", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(null, { status: 304 })),
    );
    await expect(api.episodeSegments("e1", { etag: '"x"' })).resolves.toBeNull();
  });

  it("sends no If-None-Match without an etag, and a 304 is an error unless allowed", async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 304 }));
    vi.stubGlobal("fetch", fetchMock);
    await api.episodeSegments("e1");
    expect(
      (fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].headers,
    ).not.toHaveProperty("If-None-Match");
    await expect(request("/api/x")).rejects.toMatchObject({ kind: "http", status: 304 });
  });

  it("rejects a response that does not match the schema", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ nope: 1 }))),
    );
    await expect(api.episodeSegments("e1")).rejects.toMatchObject({ code: "bad_response" });
  });
});

describe("skip calls", () => {
  it("uses the spec's routes and verbs", async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchMock);
    await api.putSkipDefault({ sponsor: "auto", intro: null });
    await api.putShowSkip("it/1", { outro: "off" });
    await api.deleteShowSkip("it/1");
    await api.unflagSegment("s1");
    await api.adminRestoreSegment("s1");
    await api.adminDeleteSegment("s1");
    await api.adminRefreshSegments("e1");
    const calls = fetchMock.mock.calls.map((c) => {
      const [u, i] = c as unknown as [string, RequestInit];
      return `${i.method} ${u}`;
    });
    expect(calls).toEqual([
      "PUT /api/skip-prefs/default",
      "PUT /api/skip-prefs/shows/it%2F1",
      "DELETE /api/skip-prefs/shows/it%2F1",
      "DELETE /api/segments/s1/flag",
      "POST /api/admin/segments/s1/restore",
      "DELETE /api/admin/segments/s1",
      "POST /api/admin/episodes/e1/segments/refresh",
    ]);
    const first = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(first[1].body as string)).toEqual({ sponsor: "auto", intro: null });
  });
});
