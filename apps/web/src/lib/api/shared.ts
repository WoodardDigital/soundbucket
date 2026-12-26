/**
 * Runtime values the app needs from `@soundbucket/api`, copied here so the app imports only types
 * from that package. Any value import from it brings zod and every schema into the bundle (the
 * schema modules build their objects at load time). `shared.test.ts` checks each copy against the
 * package, so a change there fails the web tests until it is copied over.
 */
import type { HomeLayout, Pin, RowKind, UserPreferences, View } from "@soundbucket/api";

// ---- preferences (packages/api/src/index.ts) ----

/**
 * Preferences written before the themes were renamed used `theme: "spotify" | "gmusic"` and
 * `gmusicScheme`. Map them to `modern` / `classic` / `classicScheme`; the new key wins if both are
 * present. Anything that is not a plain object passes through untouched.
 */
export function normalizeLegacyPreferences(raw: unknown): unknown {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return raw;
  const { gmusicScheme, ...rest } = raw as Record<string, unknown>;
  const out: Record<string, unknown> = { ...rest };
  if (out.theme === "spotify") out.theme = "modern";
  else if (out.theme === "gmusic") out.theme = "classic";
  if (gmusicScheme !== undefined && !("classicScheme" in out)) out.classicScheme = gmusicScheme;
  return out;
}

/** The preferences of a response, with the old theme names mapped (what the schema used to do). */
export function readPreferences(raw: unknown): UserPreferences | undefined {
  return raw === undefined ? undefined : (normalizeLegacyPreferences(raw) as UserPreferences);
}

// ---- OAuth (packages/api/src/oauth.ts) ----

export const ADMIN_OAUTH_SCOPES: readonly string[] = ["admin:read", "admin:write"];
export const isAdminScope = (s: string): boolean => ADMIN_OAUTH_SCOPES.includes(s);

// ---- YouTube (packages/api/src/youtube.ts) ----

export const YOUTUBE_TOS_TEXT =
  "Downloading from YouTube is against YouTube's terms of service. This feature is meant for private installs. You are responsible for how you use it.";

// ---- customizable Home (packages/api/src/home.ts) ----

export const HOME_MAX_ROWS = 20;
export const HOME_MAX_PINS = 30;
export const HOME_MAX_LIMIT = 30;

/** Items shown by a row of each kind when `limit` is not set (`pinned`: all of its pins). */
export const ROW_DEFAULT_LIMIT: Record<Exclude<RowKind, "pinned">, number> = {
  shortcuts: 8,
  continue: 12,
  continue_books: 6,
  continue_podcasts: 6,
  new_episodes: 10,
  recently_added: 20,
};

/** Row title when the member did not rename it. */
export const ROW_DEFAULT_TITLE: Record<RowKind, string> = {
  shortcuts: "Jump back in",
  continue: "Continue listening",
  continue_books: "Continue books",
  continue_podcasts: "Continue podcasts",
  new_episodes: "New episodes",
  recently_added: "Recently added",
  pinned: "Pinned",
};

export const VIEW_TITLE: Record<View, string> = {
  books: "Books",
  books_in_progress: "Books in progress",
  books_finished: "Finished books",
  podcasts: "Podcasts",
  podcasts_latest: "Latest episodes",
  music_albums: "Albums",
  music_artists: "Artists",
  music_playlists: "Playlists",
  requests: "Requests",
};

/** What Home shows before the member customizes it: today's Home. */
export const defaultHomeLayout = (): HomeLayout => ({
  version: 1,
  rows: [
    { id: "shortcuts", kind: "shortcuts" },
    { id: "continue", kind: "continue" },
    { id: "new_episodes", kind: "new_episodes" },
    { id: "recently_added", kind: "recently_added" },
  ],
});

/** Stable identity of a pin (two pins with the same key are the same thing). */
export const pinKey = (p: Pin): string =>
  p.type === "liked" ? "liked" : p.type === "view" ? `view:${p.view}` : `${p.type}:${p.id}`;
