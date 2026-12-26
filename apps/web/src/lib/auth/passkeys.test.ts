import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "$lib/api/client";
import { domError, installWebAuthn, REQUEST_OPTIONS, uninstallWebAuthn } from "./passkey-fakes";
import {
  CANT_USE_TEXT,
  PreparedCeremony,
  passkeyFailure,
  passkeySupport,
  passkeyText,
  proofFrom,
  suggestedName,
} from "./passkeys";

afterEach(() => {
  uninstallWebAuthn();
  vi.useRealTimers();
});

describe("passkeySupport", () => {
  it("server_off when the server says no or sends nothing (older server)", () => {
    installWebAuthn();
    expect(passkeySupport(undefined)).toBe("server_off");
    expect(passkeySupport(null)).toBe("server_off");
    expect(passkeySupport({ available: false, rpId: null })).toBe("server_off");
  });

  it("browser without WebAuthn or outside a secure context", () => {
    expect(passkeySupport({ available: true, rpId: "localhost" })).toBe("browser");
    installWebAuthn();
    vi.stubGlobal("isSecureContext", false);
    expect(passkeySupport({ available: true, rpId: "localhost" })).toBe("browser");
  });

  it("wrong_host when this page is not the passkey host, ok when it is", () => {
    installWebAuthn();
    expect(passkeySupport({ available: true, rpId: "sb.example.com" })).toBe("wrong_host");
    expect(passkeySupport({ available: true, rpId: "LOCALHOST" })).toBe("ok");
  });
});

describe("PreparedCeremony", () => {
  it("hands prepared options out once, then fetches fresh ones", async () => {
    let n = 0;
    const fetch = vi.fn(async () => ({ ceremony: `c${++n}`, publicKey: REQUEST_OPTIONS }));
    const c = new PreparedCeremony(fetch);
    c.arm();
    expect((await c.take()).ceremony).toBe("c1");
    expect((await c.take()).ceremony).toBe("c2");
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("refetches options older than 4 minutes (a ceremony lives 5)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    let n = 0;
    const c = new PreparedCeremony(async () => ({ ceremony: `c${++n}`, publicKey: {} }));
    c.arm();
    vi.setSystemTime(Date.now() + 4 * 60_000 + 1);
    expect((await c.take()).ceremony).toBe("c2");
  });

  it("a failed prefetch is reported on take, not as an unhandled rejection", async () => {
    const err = new ApiError({ kind: "network" });
    const c = new PreparedCeremony(() => Promise.reject(err));
    c.arm();
    await expect(c.take()).rejects.toBe(err);
  });

  it("proofFrom runs the assertion and pairs it with the ceremony", async () => {
    installWebAuthn();
    const c = new PreparedCeremony(async () => ({ ceremony: "c9", publicKey: REQUEST_OPTIONS }));
    const proof = await proofFrom(c);
    expect(proof.ceremony).toBe("c9");
    expect(proof.response.id).toBe("Y3JlZA");
  });
});

describe("failures and texts", () => {
  it("classifies browser errors", () => {
    expect(passkeyFailure(domError("NotAllowedError"))).toBe("cancelled");
    expect(passkeyFailure(domError("AbortError"))).toBe("cancelled");
    expect(passkeyFailure(domError("InvalidStateError"))).toBe("exists");
    expect(passkeyFailure(domError("SecurityError"))).toBe("other");
    expect(passkeyFailure(new Error("x"))).toBe("other");
  });

  it("says nothing for a cancel and the right sentence otherwise", () => {
    expect(passkeyText(domError("NotAllowedError"))).toBeNull();
    expect(passkeyText(domError("InvalidStateError"), "register")).toBe(
      "This device or key already has a passkey for your account.",
    );
    expect(passkeyText(domError("NotSupportedError"), "register")).toBe(CANT_USE_TEXT);
    expect(passkeyText(domError("NotSupportedError"))).toMatch(/couldn't be used/);
  });

  it("maps server errors with the passkey wording", () => {
    const http = (status: number, code: string, retryAfterSec?: number) =>
      new ApiError({ kind: "http", status, code, retryAfterSec });
    expect(passkeyText(http(401, "invalid_credentials"))).toBe(
      "That passkey isn't set up for this server. Sign in with your password, then add it in Account & security.",
    );
    expect(passkeyText(http(401, "invalid_challenge"))).toBe("That took too long. Try again.");
    expect(passkeyText(http(403, "invalid_passkey"))).toBe("That passkey didn't work. Try again.");
    expect(passkeyText(http(400, "passkey_verification_failed"))).toBe(CANT_USE_TEXT);
    expect(passkeyText(http(429, "rate_limited", 120))).toBe(
      "Too many attempts. Try again in 2 minutes.",
    );
    expect(passkeyText(new ApiError({ kind: "network" }))).toBe(
      "Can't reach the server. Check your connection.",
    );
  });

  it("suggests a name from the authenticator", () => {
    const r = (a: string | null, t: string[] = []) => ({
      authenticatorAttachment: a,
      response: { transports: t },
    });
    expect(suggestedName(r("platform", ["internal"]))).toBe("This device");
    expect(suggestedName(r("cross-platform", ["usb"]))).toBe("Security key");
    expect(suggestedName(r("cross-platform", ["nfc", "usb"]))).toBe("Security key");
    expect(suggestedName(r("cross-platform", ["hybrid"]))).toBe("Passkey");
    expect(suggestedName(r(null))).toBe("Passkey");
  });
});
