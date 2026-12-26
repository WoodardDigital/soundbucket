import { sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import type { Session } from "../db/schema.js";

/** `app_settings` key: when this server first ran a version that ends the legacy cookie name. */
export const LEGACY_COOKIE_CUTOVER_KEY = "legacy_session_cookie_cutover_at";

const DAY_MS = 86_400_000;

/**
 * The cutover instant (epoch ms), recorded once at the first start of this version and read back
 * on every later start. No schema change: one `app_settings` row.
 */
export function legacyCookieCutover(db: Db, nowMs: number): number {
  db.run(
    sql`INSERT OR IGNORE INTO app_settings (key, value) VALUES (${LEGACY_COOKIE_CUTOVER_KEY}, ${String(nowMs)})`,
  );
  const row = db.get<{ value: string }>(
    sql`SELECT value FROM app_settings WHERE key = ${LEGACY_COOKIE_CUTOVER_KEY}`,
  );
  const t = Number(row?.value);
  return Number.isFinite(t) && t > 0 ? t : nowMs;
}

/**
 * Over https, may a session arrive under the legacy cookie name `sb_session`? Only a web session
 * created before the cutover (it was issued under that name), and only for one idle period after
 * it: by then every such session has either been moved to `__Host-sb_session` or expired. A session
 * created by this version never is, so a cookie planted by a sibling subdomain from a fresh
 * sign-in is ignored and cannot be turned into a `__Host-` cookie.
 */
export function legacyCookieAllowed(
  session: Pick<Session, "kind" | "createdAt">,
  cutoverAt: number,
  idleDays: number,
  nowMs: number,
): boolean {
  return (
    session.kind === "web" && session.createdAt < cutoverAt && nowMs < cutoverAt + idleDays * DAY_MS
  );
}
