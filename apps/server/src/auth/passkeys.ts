import { randomBytes, randomUUID } from "node:crypto";
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from "@simplewebauthn/server";
import type {
  AuthenticationResponseJSON,
  PasskeyView,
  RegistrationResponseJSON,
} from "@soundbucket/api";
import { and, count, desc, eq, ne } from "drizzle-orm";
import { type Db, immediate } from "../db/client.js";
import { type Passkey, type PasskeyDeviceType, passkeys } from "../db/schema.js";
import type { Clock } from "./clock.js";
import { isUniqueViolation } from "./errors.js";
import type { PasskeyRp } from "./passkey-rp.js";

/** Most passkeys per account (re-checked inside the insert transaction). */
export const MAX_PASSKEYS = 10;
/** What the options ask the browser to wait for; the ceremony itself lives 5 minutes. */
export const PASSKEY_TIMEOUT_MS = 120_000;
/** EdDSA, ES256, RS256 (Windows Hello with a TPM needs RS256). */
export const PASSKEY_ALGORITHMS = [-8, -7, -257];
export const DEFAULT_PASSKEY_NAME = "Passkey";

export type AvailableRp = Extract<PasskeyRp, { available: true }>;

const parseTransports = (raw: string | null): string[] => {
  if (!raw) return [];
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? v.filter((t): t is string => typeof t === "string") : [];
  } catch {
    return [];
  }
};

/** The API view of a row: never the credential id, key or handle. */
export function passkeyView(row: Passkey, currentRpId: string | null): PasskeyView {
  return {
    id: row.id,
    name: row.name,
    createdAt: row.createdAt,
    lastUsedAt: row.lastUsedAt,
    synced: row.backedUp,
    deviceType: row.deviceType,
    transports: parseTransports(row.transports),
    usable: currentRpId !== null && row.rpId === currentRpId,
    rpId: row.rpId,
  };
}

/** The `{id, transports}` pair WebAuthn wants in allow/exclude lists. */
export const credentialDescriptor = (row: Passkey) => ({
  id: row.credentialId,
  transports: parseTransports(row.transports) as never[],
});

export interface NewPasskey {
  userId: string;
  userHandle: string;
  rpId: string;
  name: string;
  credentialId: string;
  publicKey: Uint8Array;
  signCount: number;
  transports: string[] | undefined;
  aaguid: string;
  deviceType: PasskeyDeviceType;
  backedUp: boolean;
}

export type InsertResult =
  | { ok: true; passkey: Passkey }
  | { ok: false; reason: "limit" | "exists" };

/** Passkey rows. Every method that takes a user id only ever touches that user's rows. */
export function createPasskeys({ db, now }: { db: Db; now: Clock }) {
  const own = (userId: string, id: string) => and(eq(passkeys.userId, userId), eq(passkeys.id, id));

  return {
    /** All of a user's rows, newest first (other hosts' rows included). */
    listForUser(userId: string): Passkey[] {
      return db
        .select()
        .from(passkeys)
        .where(eq(passkeys.userId, userId))
        .orderBy(desc(passkeys.createdAt), desc(passkeys.id))
        .all();
    },

    /** Rows of this user made for `rpId` (the ones that can sign in here). */
    listUsable(userId: string, rpId: string): Passkey[] {
      return db
        .select()
        .from(passkeys)
        .where(and(eq(passkeys.userId, userId), eq(passkeys.rpId, rpId)))
        .orderBy(desc(passkeys.createdAt))
        .all();
    },

    countForUser(userId: string): number {
      return (
        db.select({ n: count() }).from(passkeys).where(eq(passkeys.userId, userId)).get()?.n ?? 0
      );
    },

    countUsable(userId: string, rpId: string): number {
      return (
        db
          .select({ n: count() })
          .from(passkeys)
          .where(and(eq(passkeys.userId, userId), eq(passkeys.rpId, rpId)))
          .get()?.n ?? 0
      );
    },

    /** Rows per user (every host), for the admin user list: one grouped query. */
    countsByUser(): Map<string, number> {
      const rows = db
        .select({ userId: passkeys.userId, n: count() })
        .from(passkeys)
        .groupBy(passkeys.userId)
        .all();
      return new Map(rows.map((r) => [r.userId, r.n]));
    },

    /** Rows made for another host than `rpId` (start-up warning after a public URL change). */
    countOtherRp(rpId: string): number {
      return db.select({ n: count() }).from(passkeys).where(ne(passkeys.rpId, rpId)).get()?.n ?? 0;
    },

    /** The row of a credential, only if it was made for `rpId`. */
    findByCredential(credentialId: string, rpId: string): Passkey | undefined {
      return db
        .select()
        .from(passkeys)
        .where(and(eq(passkeys.credentialId, credentialId), eq(passkeys.rpId, rpId)))
        .get();
    },

    getOwn(userId: string, id: string): Passkey | undefined {
      return db.select().from(passkeys).where(own(userId, id)).get();
    },

    /** The handle this user's passkeys share, or a new random one (32 bytes, base64url). */
    handleFor(userId: string): string {
      const row = db
        .select({ h: passkeys.userHandle })
        .from(passkeys)
        .where(eq(passkeys.userId, userId))
        .limit(1)
        .get();
      return row?.h ?? randomBytes(32).toString("base64url");
    },

    /** Insert after re-checking the limit, in one transaction. */
    insert(input: NewPasskey): InsertResult {
      try {
        return immediate(db, (tx): InsertResult => {
          const n =
            tx.select({ n: count() }).from(passkeys).where(eq(passkeys.userId, input.userId)).get()
              ?.n ?? 0;
          if (n >= MAX_PASSKEYS) return { ok: false, reason: "limit" };
          const row = {
            id: randomUUID(),
            userId: input.userId,
            credentialId: input.credentialId,
            publicKey: Buffer.from(input.publicKey),
            signCount: input.signCount,
            transports: input.transports?.length ? JSON.stringify(input.transports) : null,
            aaguid: input.aaguid,
            deviceType: input.deviceType,
            backedUp: input.backedUp,
            userHandle: input.userHandle,
            rpId: input.rpId,
            name: input.name,
            createdAt: now(),
            lastUsedAt: null,
          } satisfies Passkey;
          tx.insert(passkeys).values(row).run();
          return { ok: true, passkey: row };
        });
      } catch (err) {
        if (isUniqueViolation(err)) return { ok: false, reason: "exists" };
        throw err;
      }
    },

    /** After a verified assertion. */
    recordUse(id: string, input: { signCount: number; backedUp: boolean }): void {
      db.update(passkeys)
        .set({ signCount: input.signCount, backedUp: input.backedUp, lastUsedAt: now() })
        .where(eq(passkeys.id, id))
        .run();
    },

    rename(userId: string, id: string, name: string): Passkey | undefined {
      return db.update(passkeys).set({ name }).where(own(userId, id)).returning().get();
    },

    remove(userId: string, id: string): Passkey | undefined {
      return db.delete(passkeys).where(own(userId, id)).returning().get();
    },

    removeAll(userId: string): number {
      return db.delete(passkeys).where(eq(passkeys.userId, userId)).run().changes;
    },
  };
}

export type PasskeysService = ReturnType<typeof createPasskeys>;

// --- WebAuthn ceremonies (the library does the cryptography) ---------------------------------

export function authenticationOptions(rp: AvailableRp, allow: Passkey[] = []) {
  return generateAuthenticationOptions({
    rpID: rp.rpId,
    allowCredentials: allow.map(credentialDescriptor),
    userVerification: "required",
    timeout: PASSKEY_TIMEOUT_MS,
  });
}

export function registrationOptions(
  rp: AvailableRp,
  user: { username: string; displayName: string | null },
  userHandle: string,
  exclude: Passkey[],
) {
  return generateRegistrationOptions({
    rpName: rp.rpName,
    rpID: rp.rpId,
    userID: Buffer.from(userHandle, "base64url"),
    userName: user.username,
    userDisplayName: user.displayName ?? user.username,
    attestationType: "none",
    timeout: PASSKEY_TIMEOUT_MS,
    excludeCredentials: exclude.map(credentialDescriptor),
    // Discoverable credentials only (sign-in is username-less); no attachment, so the browser
    // offers this device, a password manager, a security key and a phone by QR code.
    authenticatorSelection: { residentKey: "required", userVerification: "required" },
    supportedAlgorithmIDs: PASSKEY_ALGORITHMS,
  });
}

/**
 * True when the browser says the ceremony ran in a cross-origin frame (`crossOrigin: true` in the
 * client data). SoundBucket never runs a ceremony in a frame (`frame-ancestors 'none'`, no
 * Permissions-Policy delegation), so such a response is refused outright, with or without a
 * `topOrigin` (the library only checks `topOrigin` when it is present, so a framed response
 * without one would pass it). Unreadable client data counts as refused.
 */
export function isCrossOriginCeremony(clientDataJSON: unknown): boolean {
  if (typeof clientDataJSON !== "string") return true;
  try {
    const data = JSON.parse(Buffer.from(clientDataJSON, "base64url").toString("utf8")) as unknown;
    if (typeof data !== "object" || data === null) return true;
    return (data as { crossOrigin?: unknown }).crossOrigin === true;
  } catch {
    return true;
  }
}

export type RegistrationCheck =
  | {
      ok: true;
      credentialId: string;
      publicKey: Uint8Array;
      signCount: number;
      transports: string[] | undefined;
      aaguid: string;
      deviceType: PasskeyDeviceType;
      backedUp: boolean;
    }
  | { ok: false };

/** Verify a registration response; never throws for a bad response. */
export async function checkRegistration(
  rp: AvailableRp,
  response: RegistrationResponseJSON,
  expectedChallenge: string,
): Promise<RegistrationCheck> {
  if (isCrossOriginCeremony(response.response?.clientDataJSON)) return { ok: false };
  try {
    const r = await verifyRegistrationResponse({
      response: response as never,
      expectedChallenge,
      expectedOrigin: rp.origins,
      expectedRPID: rp.rpId,
      requireUserVerification: true,
      supportedAlgorithmIDs: PASSKEY_ALGORITHMS,
    });
    if (!r.verified || !r.registrationInfo.userVerified) return { ok: false };
    const info = r.registrationInfo;
    return {
      ok: true,
      credentialId: info.credential.id,
      publicKey: info.credential.publicKey,
      signCount: info.credential.counter,
      transports: info.credential.transports ?? response.response.transports,
      aaguid: info.aaguid,
      deviceType: info.credentialDeviceType === "multiDevice" ? "multi_device" : "single_device",
      backedUp: info.credentialBackedUp,
    };
  } catch {
    // The library's messages carry challenges and origins: they are never logged.
    return { ok: false };
  }
}

export type AssertionCheck =
  /** `origin` is the signed origin: the web origin or an `android:apk-key-hash:` one. */
  | { ok: true; signCount: number; backedUp: boolean; origin: string }
  | { ok: false; reason: "bad_signature" | "counter" };

/**
 * Verify an assertion against a stored row; never throws for a bad response. The counter check is
 * done here, after the signature: the library checks it before the signature, which would let an
 * unsigned response raise a "cloned authenticator" alarm. Both counters 0 (synced passkeys) pass.
 */
export async function checkAssertion(
  rp: AvailableRp,
  row: Passkey,
  response: AuthenticationResponseJSON,
  expectedChallenge: string,
): Promise<AssertionCheck> {
  if (isCrossOriginCeremony(response.response?.clientDataJSON)) {
    return { ok: false, reason: "bad_signature" };
  }
  let r: Awaited<ReturnType<typeof verifyAuthenticationResponse>>;
  try {
    r = await verifyAuthenticationResponse({
      response: response as never,
      expectedChallenge,
      expectedOrigin: rp.origins,
      expectedRPID: rp.rpId,
      credential: {
        id: row.credentialId,
        publicKey: new Uint8Array(row.publicKey),
        counter: 0,
        transports: parseTransports(row.transports) as never[],
      },
      requireUserVerification: true,
    });
  } catch {
    return { ok: false, reason: "bad_signature" };
  }
  if (!r.verified || !r.authenticationInfo.userVerified) {
    return { ok: false, reason: "bad_signature" };
  }
  const next = r.authenticationInfo.newCounter;
  if ((next > 0 || row.signCount > 0) && next <= row.signCount) {
    return { ok: false, reason: "counter" };
  }
  return {
    ok: true,
    signCount: next,
    backedUp: r.authenticationInfo.credentialBackedUp,
    origin: r.authenticationInfo.origin,
  };
}
