import { describe, expect, it, vi } from "vitest";
import { ApiError, api, request } from "./client";

function fail(status: number, error: Record<string, unknown>): typeof fetch {
  return vi.fn(async () => new Response(JSON.stringify({ error }), { status })) as never;
}

describe("album request errors", () => {
  it("keeps the itemId of an already_in_library 409", async () => {
    const err = (await request("/api/requests", {
      method: "POST",
      body: { mbid: "x" },
      fetchImpl: fail(409, {
        code: "already_in_library",
        message: "this album is already in the library",
        itemId: "al7",
      }),
    }).catch((e: unknown) => e)) as ApiError;
    expect(err).toBeInstanceOf(ApiError);
    expect(err.code).toBe("already_in_library");
    expect(err.itemId).toBe("al7");
  });

  it("leaves itemId unset on other errors", async () => {
    const err = (await request("/api/requests", {
      fetchImpl: fail(429, { code: "request_quota", message: "x" }),
    }).catch((e: unknown) => e)) as ApiError;
    expect(err.code).toBe("request_quota");
    expect(err.itemId).toBeUndefined();
  });
});

describe("deleteRequest", () => {
  it("sends DELETE to the request and accepts the empty 204", async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchMock);
    try {
      await expect(api.deleteRequest("r 1")).resolves.toBeUndefined();
      const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
      expect(url).toContain("/api/requests/r%201");
      expect(init.method).toBe("DELETE");
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
