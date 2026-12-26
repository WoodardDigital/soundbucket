import type { Clock } from "./clock.js";
import { randomToken } from "./crypto.js";

export type CeremonyPurpose = "login" | "register" | "stepup";

/** One WebAuthn challenge waiting for its answer. */
export interface Ceremony {
  /** Sent to the client as `ceremony` (in bodies only, never in URLs or logs). */
  id: string;
  purpose: CeremonyPurpose;
  /** base64url challenge, as put in the options. */
  challenge: string;
  /** Who asked: null for sign-in (nobody is known yet). */
  userId: string | null;
  /** The asking session: null for sign-in. */
  sessionId: string | null;
  /** Registration only: the user handle given to the authenticator (base64url). */
  userHandle?: string;
  expiresAt: number;
}

export const CEREMONY_TTL_MS = 5 * 60_000;

/**
 * Capacity per purpose. Each purpose has its own store, so public sign-in options (anyone can ask
 * for them) can never evict a signed-in member's registration or step-up. Past a cap the oldest of
 * that purpose goes; registration and step-up also keep at most `PER_SESSION` per session, so one
 * session cannot push out the others.
 */
export const CEREMONY_LIMITS = {
  login: 50_000,
  register: 5000,
  stepup: 5000,
  PER_SESSION: 4,
} as const;

/**
 * Passkey ceremonies, in memory (the server is a single process on both deploy targets; a restart
 * only makes the user tap again). Single use: `take` removes the entry before any check.
 */
export function createPasskeyCeremonies(now: Clock) {
  const stores: Record<CeremonyPurpose, Map<string, Ceremony>> = {
    login: new Map(),
    register: new Map(),
    stepup: new Map(),
  };

  function makeRoom(map: Map<string, Ceremony>, cap: number, t: number): void {
    // Same TTL for all and Map keeps insertion order: the expired ones are at the front.
    for (const [id, c] of map) {
      if (c.expiresAt > t) break;
      map.delete(id);
    }
    while (map.size >= cap) {
      const oldest = map.keys().next();
      if (oldest.done) break;
      map.delete(oldest.value);
    }
  }

  /** Drop the oldest ceremonies of this session past `PER_SESSION - 1`, leaving room for one more. */
  function limitSession(map: Map<string, Ceremony>, sessionId: string): void {
    const mine: string[] = [];
    for (const [id, c] of map) if (c.sessionId === sessionId) mine.push(id);
    for (const id of mine.slice(0, Math.max(0, mine.length - CEREMONY_LIMITS.PER_SESSION + 1))) {
      map.delete(id);
    }
  }

  return {
    create(input: Omit<Ceremony, "id" | "expiresAt">): Ceremony {
      const t = now();
      const map = stores[input.purpose];
      makeRoom(map, CEREMONY_LIMITS[input.purpose], t);
      if (input.purpose !== "login" && input.sessionId) limitSession(map, input.sessionId);
      const c: Ceremony = { ...input, id: randomToken(32), expiresAt: t + CEREMONY_TTL_MS };
      map.set(c.id, c);
      return c;
    },
    /** The live ceremony of this purpose, or undefined. Spent either way (whatever its purpose). */
    take(id: string, purpose: CeremonyPurpose): Ceremony | undefined {
      let found: Ceremony | undefined;
      for (const map of Object.values(stores)) {
        const c = map.get(id);
        if (c) {
          map.delete(id);
          found = c;
        }
      }
      if (!found || found.purpose !== purpose || found.expiresAt <= now()) return undefined;
      return found;
    },
    get size(): number {
      return stores.login.size + stores.register.size + stores.stepup.size;
    },
  };
}

export type PasskeyCeremonies = ReturnType<typeof createPasskeyCeremonies>;
