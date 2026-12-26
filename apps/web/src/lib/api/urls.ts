/**
 * Pure URL helpers for the API. No imports: the service worker uses these, and it must not pull in
 * the API client.
 */

/** Cover image URL (`?v=` is the cover hash, so the URL changes when the art does), or null. */
export function coverUrl(
  id: string,
  hash: string | null,
  size: "thumb" | "full" = "thumb",
): string | null {
  if (!hash) return null;
  return `/api/items/${encodeURIComponent(id)}/cover?size=${size}&v=${encodeURIComponent(hash)}`;
}
