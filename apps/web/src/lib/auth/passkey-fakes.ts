/**
 * Test helpers: a fake WebAuthn browser (`navigator.credentials`, `PublicKeyCredential`, a secure
 * context) and credentials shaped like the ones browsers and password managers return, without
 * `toJSON`. Used by the passkey tests only.
 */
import { vi } from "vitest";

const buf = (...n: number[]) => new Uint8Array(n).buffer;

/** A credential from `get()`, as a password-manager extension may hand it over: no `toJSON`. */
export function assertionCred(over: Record<string, unknown> = {}) {
  return {
    id: "Y3JlZA",
    rawId: buf(99, 114, 101, 100),
    type: "public-key",
    authenticatorAttachment: "platform",
    getClientExtensionResults: () => ({}),
    response: {
      clientDataJSON: buf(1, 2, 3),
      authenticatorData: buf(4, 5),
      signature: buf(255, 254),
      userHandle: buf(7),
    },
    ...over,
  };
}

/** A credential from `create()`, no `toJSON`. */
export function attestationCred(over: Record<string, unknown> = {}, transports = ["internal"]) {
  return {
    id: "bmV3",
    rawId: buf(110, 101, 119),
    type: "public-key",
    authenticatorAttachment: "platform",
    getClientExtensionResults: () => ({}),
    response: {
      clientDataJSON: buf(1),
      attestationObject: buf(2, 3),
      getTransports: () => transports,
    },
    ...over,
  };
}

/** The response JSON `assertionCred()` turns into. */
export const ASSERTION_JSON = {
  id: "Y3JlZA",
  rawId: "Y3JlZA",
  type: "public-key",
  authenticatorAttachment: "platform",
  clientExtensionResults: {},
  response: {
    clientDataJSON: "AQID",
    authenticatorData: "BAU",
    signature: "__4",
    userHandle: "Bw",
  },
};

export const REQUEST_OPTIONS = {
  challenge: "AAEC",
  rpId: "localhost",
  userVerification: "required",
  allowCredentials: [],
  timeout: 120000,
};

export const CREATION_OPTIONS = {
  challenge: "AAEC",
  rp: { id: "localhost", name: "SoundBucket" },
  user: { id: "dXNlcg", name: "ann", displayName: "Ann" },
  pubKeyCredParams: [{ type: "public-key", alg: -7 }],
  excludeCredentials: [{ id: "b2xk", type: "public-key", transports: ["usb"] }],
  authenticatorSelection: { residentKey: "required", userVerification: "required" },
};

export const domError = (name: string) => new DOMException(name, name);

/**
 * Install a browser that supports passkeys. `get` / `create` are vi.fn()s; by default a conditional
 * `get` waits until aborted (as browsers do) and a modal one resolves an assertion.
 */
export function installWebAuthn(opts: { conditional?: boolean } = {}) {
  const get = vi.fn((req: CredentialRequestOptions) => {
    if (req.mediation === "conditional") {
      return new Promise((_resolve, reject) => {
        req.signal?.addEventListener("abort", () => reject(domError("AbortError")));
      });
    }
    return Promise.resolve(assertionCred());
  });
  const create = vi.fn(async () => attestationCred());
  // A constructor, as the real one is (support checks test `typeof === "function"`).
  const FakePKC = Object.assign(function PublicKeyCredential() {}, {
    isConditionalMediationAvailable: async () => opts.conditional ?? false,
  });
  vi.stubGlobal("PublicKeyCredential", FakePKC);
  vi.stubGlobal("isSecureContext", true);
  Object.defineProperty(navigator, "credentials", {
    configurable: true,
    value: { get, create },
  });
  return { get, create };
}

export function uninstallWebAuthn() {
  vi.unstubAllGlobals();
  Object.defineProperty(navigator, "credentials", { configurable: true, value: undefined });
}

/** `passkeys` of `/api/me` for a server where passkeys work at this (test) address. */
export const mePasskeys = (over: Record<string, unknown> = {}) => ({
  available: true,
  rpId: "localhost",
  origin: "http://localhost:3000",
  reason: null,
  count: 0,
  max: 10,
  ...over,
});
