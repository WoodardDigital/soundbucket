import type { Clock } from "../auth/clock.js";
import { randomToken } from "../auth/crypto.js";
import { REQUEST_TTL_MS } from "../auth/oauth.js";

/** An authorization request that passed validation and now waits for the member's decision. */
export interface PendingAuthRequest {
  id: string;
  /** The member who was signed in when the request arrived; nobody else may decide it. */
  userId: string;
  clientId: string;
  clientName: string;
  redirectUri: string;
  codeChallenge: string;
  resource: string;
  state: string | undefined;
  /** Scopes the client asked for (already narrowed for this user). */
  scopes: string[];
  expiresAt: number;
}

const MAX_PENDING = 5000;

/** In memory, 10 minutes (lost on restart, like the rate limiters). Single use. */
export function createPendingRequests(now: Clock) {
  const map = new Map<string, PendingAuthRequest>();

  function sweep(t: number): void {
    for (const [id, r] of map) if (r.expiresAt <= t) map.delete(id);
    while (map.size > MAX_PENDING) {
      const oldest = map.keys().next();
      if (oldest.done) break;
      map.delete(oldest.value);
    }
  }

  return {
    create(input: Omit<PendingAuthRequest, "id" | "expiresAt">): PendingAuthRequest {
      const t = now();
      sweep(t);
      const r: PendingAuthRequest = {
        ...input,
        id: randomToken(24),
        expiresAt: t + REQUEST_TTL_MS,
      };
      map.set(r.id, r);
      return r;
    },
    /** Live request, or undefined. */
    get(id: string): PendingAuthRequest | undefined {
      const r = map.get(id);
      if (!r) return undefined;
      if (r.expiresAt <= now()) {
        map.delete(id);
        return undefined;
      }
      return r;
    },
    delete(id: string): void {
      map.delete(id);
    },
    get size(): number {
      return map.size;
    },
  };
}

export type PendingRequests = ReturnType<typeof createPendingRequests>;
