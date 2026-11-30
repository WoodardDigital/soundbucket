import type { UserPreferences } from "@soundbucket/api";

/** Autoplay similar music when an album or playlist ends: on unless the member turned it off. */
export function musicAutoplay(prefs: UserPreferences | null | undefined): boolean {
  return prefs?.musicAutoplay ?? true;
}
