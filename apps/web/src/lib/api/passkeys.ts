/**
 * Passkey endpoints (docs/API.md "Passkeys"). Kept out of `client.ts` so the startup bundle does
 * not carry them: only the screens that use passkeys import this module.
 */
import type {
  AdminPasskeysRemoved,
  AdminPasskeysResponse,
  AuthenticationResponseJSON,
  PasskeyOptionsResponse,
  PasskeyProof,
  PasskeyResponse,
  PasskeysListResponse,
  RegistrationResponseJSON,
  SessionResponse,
  StepUpFields,
  VersionResponse,
} from "@soundbucket/api";
import { request } from "./client";

const enc = encodeURIComponent;
const OPTIONS = ["ceremony", "publicKey"] as const;

export const passkeyApi = {
  /** Public. `passkeys` is absent on older servers: treat that as unavailable. */
  version: () => request<VersionResponse>("/api/version", { public: true, expect: ["version"] }),

  // sign in (public)
  loginOptions: () =>
    request<PasskeyOptionsResponse>("/api/auth/passkey/options", {
      method: "POST",
      body: {},
      public: true,
      expect: OPTIONS,
    }),
  loginVerify: (ceremony: string, response: AuthenticationResponseJSON) =>
    request<SessionResponse>("/api/auth/passkey/verify", {
      method: "POST",
      body: { ceremony, response, client: "web" },
      public: true,
      expect: ["user"],
    }),

  // the signed-in user's passkeys
  list: () => request<PasskeysListResponse>("/api/me/passkeys", { expect: ["passkeys[]"] }),
  /** Needs a step-up: the password (+ code) or a passkey proof. */
  registerOptions: (step: StepUpFields) =>
    request<PasskeyOptionsResponse>("/api/me/passkeys/options", {
      method: "POST",
      body: step,
      expect: OPTIONS,
    }),
  register: (ceremony: string, response: RegistrationResponseJSON, name?: string) =>
    request<PasskeyResponse>("/api/me/passkeys", {
      method: "POST",
      body: name ? { ceremony, response, name } : { ceremony, response },
      expect: ["passkey"],
    }),
  rename: (id: string, name: string) =>
    request<PasskeyResponse>(`/api/me/passkeys/${enc(id)}`, {
      method: "PATCH",
      body: { name },
      expect: ["passkey"],
    }),
  remove: (id: string) =>
    request<{ ok: true }>(`/api/me/passkeys/${enc(id)}`, { method: "DELETE", expect: [] }),
  /** Options for a passkey step-up proof: one action each. */
  stepUpOptions: () =>
    request<PasskeyOptionsResponse>("/api/me/passkeys/step-up", {
      method: "POST",
      body: {},
      expect: OPTIONS,
    }),

  // account actions with a passkey proof in place of the password (and code)
  changePassword: (newPassword: string, passkey: PasskeyProof) =>
    request<{ ok: true }>("/api/me/password", {
      method: "POST",
      body: { newPassword, passkey },
      expect: [],
    }),
  totpBegin: (passkey: PasskeyProof) =>
    request<{ secret: string; otpauthUri: string }>("/api/me/totp/begin", {
      method: "POST",
      body: { passkey },
      expect: ["secret", "otpauthUri"],
    }),
  totpDisable: (passkey: PasskeyProof) =>
    request<{ ok: true }>("/api/me/totp/disable", {
      method: "POST",
      body: { passkey },
      expect: [],
    }),
  recoveryCodes: (passkey: PasskeyProof) =>
    request<{ recoveryCodes: string[] }>("/api/me/recovery-codes", {
      method: "POST",
      body: { passkey },
      expect: ["recoveryCodes[]"],
    }),

  // admin
  adminList: (userId: string) =>
    request<AdminPasskeysResponse>(`/api/admin/users/${enc(userId)}/passkeys`, {
      expect: ["passkeys[]"],
    }),
  adminRemove: (userId: string, passkeyId: string) =>
    request<{ ok: true }>(`/api/admin/users/${enc(userId)}/passkeys/${enc(passkeyId)}`, {
      method: "DELETE",
      expect: [],
    }),
  adminRemoveAll: (userId: string) =>
    request<AdminPasskeysRemoved>(`/api/admin/users/${enc(userId)}/passkeys`, {
      method: "DELETE",
      expect: ["removed"],
    }),
};
