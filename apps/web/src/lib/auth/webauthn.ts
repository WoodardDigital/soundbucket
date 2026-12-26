/**
 * The browser half of passkeys (WebAuthn), loaded with `import()` only when a passkey is used, so it
 * stays out of the startup bundle (see `passkeys.ts` for the cheap checks every screen needs).
 *
 * The server sends the standard WebAuthn options JSON and wants the standard response JSON back.
 * Binary fields are base64url there and `ArrayBuffer`s here; this module converts both ways by hand.
 * It never uses `PublicKeyCredential.parseCreationOptionsFromJSON` / `parseRequestOptionsFromJSON` or
 * `credential.toJSON()`: older iOS Safari lacks them, and credentials made by a password manager's
 * extension do not always have `toJSON`. One code path for every browser. The server checks
 * everything, so nothing here is security-critical.
 */
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from "@soundbucket/api";

type Json = Record<string, unknown>;

/** base64url (padding optional) to bytes. */
export function fromB64url(s: string): ArrayBuffer {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out.buffer;
}

/** Bytes to base64url without padding. */
export function toB64url(data: ArrayBuffer | ArrayBufferView): string {
  const bytes =
    data instanceof ArrayBuffer
      ? new Uint8Array(data)
      : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

type Descriptor = { id: string; type?: string; transports?: string[] };

function descriptors(list: unknown): PublicKeyCredentialDescriptor[] | undefined {
  if (!Array.isArray(list)) return undefined;
  return (list as Descriptor[]).map((d) => ({
    type: "public-key",
    id: fromB64url(d.id),
    ...(d.transports ? { transports: d.transports as AuthenticatorTransport[] } : {}),
  }));
}

/** `PublicKeyCredentialCreationOptionsJSON` to what `navigator.credentials.create` takes. */
export function creationOptions(json: Json): PublicKeyCredentialCreationOptions {
  const user = json.user as { id: string; name: string; displayName: string };
  const out = {
    ...json,
    challenge: fromB64url(json.challenge as string),
    user: { ...user, id: fromB64url(user.id) },
  } as unknown as PublicKeyCredentialCreationOptions;
  const exclude = descriptors(json.excludeCredentials);
  if (exclude) out.excludeCredentials = exclude;
  return out;
}

/** `PublicKeyCredentialRequestOptionsJSON` to what `navigator.credentials.get` takes. */
export function requestOptions(json: Json): PublicKeyCredentialRequestOptions {
  const out = {
    ...json,
    challenge: fromB64url(json.challenge as string),
  } as unknown as PublicKeyCredentialRequestOptions;
  const allow = descriptors(json.allowCredentials);
  if (allow) out.allowCredentials = allow;
  return out;
}

// `id` is always derived from `rawId`: the server's library requires `id === base64url(rawId)`, and a
// browser or password-manager shim may report it padded, as standard base64, or not at all.
const common = (cred: PublicKeyCredential) => ({
  id: toB64url(cred.rawId),
  rawId: toB64url(cred.rawId),
  type: "public-key" as const,
  authenticatorAttachment: cred.authenticatorAttachment ?? null,
  clientExtensionResults: (cred.getClientExtensionResults?.() ?? {}) as Record<string, unknown>,
});

/** A credential from `create()` as `RegistrationResponseJSON`. */
export function registrationJSON(cred: PublicKeyCredential): RegistrationResponseJSON {
  const r = cred.response as AuthenticatorAttestationResponse;
  let transports: string[] = [];
  try {
    transports = r.getTransports?.() ?? [];
  } catch {
    // some password-manager shims throw instead of leaving it out
  }
  return {
    ...common(cred),
    response: {
      clientDataJSON: toB64url(r.clientDataJSON),
      attestationObject: toB64url(r.attestationObject),
      transports,
    },
  };
}

/** A credential from `get()` as `AuthenticationResponseJSON`. */
export function authenticationJSON(cred: PublicKeyCredential): AuthenticationResponseJSON {
  const r = cred.response as AuthenticatorAssertionResponse;
  return {
    ...common(cred),
    response: {
      clientDataJSON: toB64url(r.clientDataJSON),
      authenticatorData: toB64url(r.authenticatorData),
      signature: toB64url(r.signature),
      userHandle: r.userHandle ? toB64url(r.userHandle) : null,
    },
  };
}

/** Runs `navigator.credentials.create` with the server's options; call it straight from a tap. */
export async function createPasskey(publicKey: Json): Promise<RegistrationResponseJSON> {
  const cred = (await navigator.credentials.create({
    publicKey: creationOptions(publicKey),
  })) as PublicKeyCredential | null;
  if (!cred) throw new DOMException("no credential", "NotAllowedError");
  return registrationJSON(cred);
}

/**
 * Runs `navigator.credentials.get`. `conditional` asks for the autofill (conditional mediation)
 * form, which waits until the person picks a passkey from the username field's suggestions.
 */
export async function getPasskey(
  publicKey: Json,
  opts: { signal?: AbortSignal; conditional?: boolean } = {},
): Promise<AuthenticationResponseJSON> {
  const cred = (await navigator.credentials.get({
    publicKey: requestOptions(publicKey),
    ...(opts.signal ? { signal: opts.signal } : {}),
    ...(opts.conditional ? { mediation: "conditional" as CredentialMediationRequirement } : {}),
  })) as PublicKeyCredential | null;
  if (!cred) throw new DOMException("no credential", "NotAllowedError");
  return authenticationJSON(cred);
}

/** Whether the browser offers passkeys in the username field's autofill. */
export async function conditionalAvailable(): Promise<boolean> {
  const pkc = window.PublicKeyCredential as unknown as {
    isConditionalMediationAvailable?: () => Promise<boolean>;
  };
  try {
    return (await pkc.isConditionalMediationAvailable?.()) === true;
  } catch {
    return false;
  }
}
