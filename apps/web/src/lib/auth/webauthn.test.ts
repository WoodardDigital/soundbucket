import { afterEach, describe, expect, it } from "vitest";
import {
  ASSERTION_JSON,
  assertionCred,
  attestationCred,
  CREATION_OPTIONS,
  installWebAuthn,
  REQUEST_OPTIONS,
  uninstallWebAuthn,
} from "./passkey-fakes";
import {
  authenticationJSON,
  conditionalAvailable,
  createPasskey,
  creationOptions,
  fromB64url,
  getPasskey,
  registrationJSON,
  requestOptions,
  toB64url,
} from "./webauthn";

afterEach(uninstallWebAuthn);

const bytes = (b: ArrayBuffer) => [...new Uint8Array(b)];

describe("base64url", () => {
  it("decodes with or without padding, and URL-safe letters", () => {
    expect(bytes(fromB64url("AQID"))).toEqual([1, 2, 3]);
    expect(bytes(fromB64url("BAU"))).toEqual([4, 5]);
    expect(bytes(fromB64url("BAU="))).toEqual([4, 5]);
    expect(bytes(fromB64url("__4"))).toEqual([255, 254]);
    expect(bytes(fromB64url(""))).toEqual([]);
  });

  it("encodes without padding, from a buffer or a view", () => {
    expect(toB64url(new Uint8Array([255, 254]).buffer)).toBe("__4");
    expect(toB64url(new Uint8Array([251, 255]))).toBe("-_8");
    const view = new Uint8Array([9, 1, 2, 3, 9]).subarray(1, 4);
    expect(toB64url(view)).toBe("AQID");
  });

  it("round-trips every byte value", () => {
    const all = new Uint8Array(256).map((_, i) => i);
    expect(bytes(fromB64url(toB64url(all)))).toEqual([...all]);
  });
});

describe("options in", () => {
  it("turns creation options' binary fields into bytes and keeps the rest", () => {
    const o = creationOptions(CREATION_OPTIONS);
    expect(bytes(o.challenge as ArrayBuffer)).toEqual([0, 1, 2]);
    expect(bytes(o.user.id as ArrayBuffer)).toEqual([...new TextEncoder().encode("user")]);
    expect(o.user.name).toBe("ann");
    expect(o.rp).toEqual({ id: "localhost", name: "SoundBucket" });
    expect(o.excludeCredentials?.[0].type).toBe("public-key");
    expect(bytes(o.excludeCredentials?.[0].id as ArrayBuffer)).toEqual([
      ...new TextEncoder().encode("old"),
    ]);
    expect(o.excludeCredentials?.[0].transports).toEqual(["usb"]);
    expect(o.authenticatorSelection?.residentKey).toBe("required");
  });

  it("turns request options' challenge and allowCredentials into bytes", () => {
    const o = requestOptions({
      ...REQUEST_OPTIONS,
      allowCredentials: [{ id: "AQID", type: "public-key" }],
    });
    expect(bytes(o.challenge as ArrayBuffer)).toEqual([0, 1, 2]);
    expect(bytes(o.allowCredentials?.[0].id as ArrayBuffer)).toEqual([1, 2, 3]);
    expect(o.userVerification).toBe("required");
  });
});

describe("responses out (credentials without toJSON)", () => {
  it("builds AuthenticationResponseJSON by hand", () => {
    const cred = assertionCred();
    expect("toJSON" in cred).toBe(false);
    expect(authenticationJSON(cred as unknown as PublicKeyCredential)).toEqual(ASSERTION_JSON);
  });

  it("sends a missing user handle and attachment as null", () => {
    const cred = assertionCred({ authenticatorAttachment: undefined });
    (cred.response as { userHandle: ArrayBuffer | null }).userHandle = null;
    const json = authenticationJSON(cred as unknown as PublicKeyCredential);
    expect(json.response.userHandle).toBeNull();
    expect(json.authenticatorAttachment).toBeNull();
  });

  it("builds RegistrationResponseJSON with transports from getTransports()", () => {
    const json = registrationJSON(
      attestationCred({}, ["usb", "nfc"]) as unknown as PublicKeyCredential,
    );
    expect(json).toEqual({
      id: "bmV3",
      rawId: "bmV3",
      type: "public-key",
      authenticatorAttachment: "platform",
      clientExtensionResults: {},
      response: { clientDataJSON: "AQ", attestationObject: "AgM", transports: ["usb", "nfc"] },
    });
  });

  it("copes with a credential that has no getTransports or extension results", () => {
    const cred = attestationCred({ getClientExtensionResults: undefined });
    (cred.response as { getTransports?: unknown }).getTransports = undefined;
    const json = registrationJSON(cred as unknown as PublicKeyCredential);
    expect(json.response.transports).toEqual([]);
    expect(json.clientExtensionResults).toEqual({});
  });
});

describe("credential id", () => {
  // bytes that differ between the two alphabets and need padding
  const raw = new Uint8Array([251, 255]).buffer; // "-_8" (url), "+/8=" (standard, padded)
  const bad = ["-_8=", "+/8=", "+/8", undefined, ""];

  it.each(bad)("registration id comes from rawId when the credential says %j", (id) => {
    const json = registrationJSON(
      attestationCred({ id, rawId: raw }) as unknown as PublicKeyCredential,
    );
    expect(json.id).toBe("-_8");
    expect(json.rawId).toBe("-_8");
  });

  it.each(bad)("assertion id comes from rawId when the credential says %j", (id) => {
    const json = authenticationJSON(
      assertionCred({ id, rawId: raw }) as unknown as PublicKeyCredential,
    );
    expect(json.id).toBe("-_8");
    expect(json.rawId).toBe("-_8");
  });
});

describe("browser calls", () => {
  it("get: passes converted options, the signal and conditional mediation", async () => {
    const { get } = installWebAuthn();
    const ctrl = new AbortController();
    const out = getPasskey(REQUEST_OPTIONS, { signal: ctrl.signal, conditional: true });
    const req = get.mock.calls[0][0];
    expect(req.mediation).toBe("conditional");
    expect(req.signal).toBe(ctrl.signal);
    expect(bytes(req.publicKey?.challenge as ArrayBuffer)).toEqual([0, 1, 2]);
    ctrl.abort();
    await expect(out).rejects.toMatchObject({ name: "AbortError" });
  });

  it("get: a modal request returns the response JSON", async () => {
    const { get } = installWebAuthn();
    await expect(getPasskey(REQUEST_OPTIONS)).resolves.toEqual(ASSERTION_JSON);
    expect(get.mock.calls[0][0].mediation).toBeUndefined();
  });

  it("get or create resolving to null counts as a cancel", async () => {
    const { get, create } = installWebAuthn();
    get.mockResolvedValueOnce(null as never);
    create.mockResolvedValueOnce(null as never);
    await expect(getPasskey(REQUEST_OPTIONS)).rejects.toMatchObject({ name: "NotAllowedError" });
    await expect(createPasskey(CREATION_OPTIONS)).rejects.toMatchObject({
      name: "NotAllowedError",
    });
  });

  it("create returns the registration JSON", async () => {
    const { create } = installWebAuthn();
    const json = await createPasskey(CREATION_OPTIONS);
    expect(json.response.attestationObject).toBe("AgM");
    expect(json.response.transports).toEqual(["internal"]);
    const pk = (create.mock.calls[0] as unknown as [CredentialCreationOptions])[0].publicKey;
    expect(bytes(pk?.user.id as ArrayBuffer)).toEqual([...new TextEncoder().encode("user")]);
  });

  it("conditionalAvailable follows the browser, and is false when it is missing or throws", async () => {
    installWebAuthn({ conditional: true });
    expect(await conditionalAvailable()).toBe(true);
    installWebAuthn({ conditional: false });
    expect(await conditionalAvailable()).toBe(false);
    (
      window.PublicKeyCredential as unknown as Record<string, unknown>
    ).isConditionalMediationAvailable = () => Promise.reject(new Error("x"));
    expect(await conditionalAvailable()).toBe(false);
  });
});
