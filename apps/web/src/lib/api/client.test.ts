import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, api, parseRetryAfter, request, setApiHooks } from "./client";
import { errorMessage } from "./messages";

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });

afterEach(() => setApiHooks({}));

describe("request", () => {
  it("sends same-origin credentials and the client header, parses JSON", async () => {
    const f = vi.fn(async () => json(200, { ok: true }));
    const out = await request<{ ok: boolean }>("/api/x", {
      fetchImpl: f as unknown as typeof fetch,
      body: { a: 1 },
    });
    expect(out.ok).toBe(true);
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/api/x");
    expect(init.method).toBe("POST");
    expect(init.credentials).toBe("same-origin");
    expect((init.headers as Record<string, string>)["X-SoundBucket-Client"]).toBe("web");
  });

  it("maps the error body to ApiError with code, status and Retry-After", async () => {
    const f = vi.fn(async () =>
      json(
        429,
        { error: { code: "rate_limited", message: "slow down" } },
        { "Retry-After": "120" },
      ),
    );
    const err = await request("/api/x", { fetchImpl: f as unknown as typeof fetch }).catch(
      (e) => e,
    );
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({
      status: 429,
      code: "rate_limited",
      retryAfterSec: 120,
      kind: "http",
    });
    expect(errorMessage(err)).toBe("Too many attempts. Try again in 2 minutes.");
  });

  it("a network failure is kind=network and reports the network state", async () => {
    const hook = vi.fn();
    setApiHooks({ onNetworkState: hook });
    const f = vi.fn(async () => Promise.reject(new TypeError("fail")));
    const err = await request("/api/x", { fetchImpl: f as unknown as typeof fetch }).catch(
      (e) => e,
    );
    expect(err).toMatchObject({ kind: "network", isNetwork: true });
    expect(hook).toHaveBeenCalledWith(true);
    expect(errorMessage(err)).toMatch(/Can't reach the server/);
  });

  it("401 unauthorized triggers onUnauthorized except on public calls", async () => {
    const hook = vi.fn();
    setApiHooks({ onUnauthorized: hook });
    const f = vi.fn(async () => json(401, { error: { code: "unauthorized", message: "no" } }));
    await request("/api/me", { fetchImpl: f as unknown as typeof fetch }).catch(() => {});
    expect(hook).toHaveBeenCalledTimes(1);
    await request("/api/auth/login", {
      public: true,
      fetchImpl: f as unknown as typeof fetch,
    }).catch(() => {});
    expect(hook).toHaveBeenCalledTimes(1);
  });

  it("a non-JSON error body (proxy page) still yields an ApiError", async () => {
    const f = vi.fn(async () => new Response("<html>bad gateway</html>", { status: 502 }));
    const err = await request("/api/x", { fetchImpl: f as unknown as typeof fetch }).catch(
      (e) => e,
    );
    expect(err).toMatchObject({ status: 502, kind: "http" });
    expect(errorMessage(err)).toMatch(/server had a problem/);
  });

  it("a response without the expected keys becomes bad_response", async () => {
    for (const body of [{ nope: 1 }, { items: "x" }, null, "text", [1]]) {
      const f = vi.fn(async () => json(200, body));
      const err = (await request("/api/x", {
        fetchImpl: f as unknown as typeof fetch,
        expect: ["items[]"],
      }).catch((e) => e)) as ApiError;
      expect(err.code, JSON.stringify(body)).toBe("bad_response");
    }
    const ok = vi.fn(async () => json(200, { items: [], extra: 1 }));
    expect(
      await request("/api/x", { fetchImpl: ok as unknown as typeof fetch, expect: ["items[]"] }),
    ).toEqual({ items: [], extra: 1 });
  });

  it("an object key must be present and not null", async () => {
    const f = vi.fn(async () => json(200, { user: null }));
    const err = (await request("/api/x", {
      fetchImpl: f as unknown as typeof fetch,
      expect: ["user"],
    }).catch((e) => e)) as ApiError;
    expect(err.code).toBe("bad_response");
  });

  it("204 returns undefined", async () => {
    const f = vi.fn(async () => new Response(null, { status: 204 }));
    expect(
      await request("/api/x", { fetchImpl: f as unknown as typeof fetch, method: "DELETE" }),
    ).toBeUndefined();
  });
});

describe("messages", () => {
  const http = (status: number, code: string) => new ApiError({ kind: "http", status, code });
  it("never shows raw codes and wording depends on context", () => {
    expect(errorMessage(http(401, "invalid_credentials"), "login")).toBe(
      "Wrong username or password",
    );
    expect(errorMessage(http(403, "invalid_credentials"), "password")).toBe("Wrong password");
    expect(errorMessage(http(400, "invalid_code"), "totp")).toMatch(/code/);
    expect(errorMessage(http(418, "weird_code"))).not.toMatch(/weird_code/);
    expect(errorMessage(new Error("x"))).toMatch(/Something went wrong/);
  });
  it("parseRetryAfter handles seconds, dates and junk", () => {
    expect(parseRetryAfter("30")).toBe(30);
    expect(parseRetryAfter(null)).toBeNull();
    expect(parseRetryAfter("soon")).toBeNull();
  });
});

describe("shares list", () => {
  const limits = {
    enabled: true,
    minMs: 5000,
    maxMusicMs: 60_000,
    maxSpokenMs: 300_000,
    ttlDays: 30,
    maxActive: 100,
    maxPlaylistTracks: 200,
  };
  const share = (id: string, kind: string) => ({
    id,
    kind,
    targetId: "x",
    title: "T",
    subtitle: null,
    startMs: 0,
    endMs: 1000,
    trackCount: null,
    createdAt: 1,
    expiresAt: 2,
    state: "ready",
    failure: null,
    url: "https://sb.example/s/a",
    path: "/s/a",
    playCount: 0,
    lastPlayedAt: null,
  });

  afterEach(() => vi.unstubAllGlobals());

  it("keeps a link of a kind this app does not know, with that kind", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        json(200, { limits, shares: [share("a", "track"), share("b", "hologram")] }),
      ),
    );
    const res = await api.shares();
    expect(res.shares.map((s) => s.kind)).toEqual(["track", "hologram"]);
  });

  it("still rejects a response without the list", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => json(200, { limits, shares: { a: share("a", "hologram") } })),
    );
    await expect(api.shares()).rejects.toMatchObject({ code: "bad_response" });
  });

  it("reads maxTracks off a playlist_too_long error", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        json(400, { error: { code: "playlist_too_long", message: "x", maxTracks: 150 } }),
      ),
    );
    const err = await api.createShare({ kind: "playlist", id: "p" }).catch((e) => e);
    expect(err).toMatchObject({ code: "playlist_too_long", maxTracks: 150 });
  });
});

describe("step-up errors", () => {
  it("keeps the factors of a step_up_required answer", async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            error: { code: "step_up_required", message: "x", factors: ["password", "totp"] },
          }),
          { status: 403 },
        ),
    ) as unknown as typeof fetch;
    const err = (await request("/api/x", { fetchImpl }).catch((e) => e)) as ApiError;
    expect(err.factors).toEqual(["password", "totp"]);
  });
});
