/**
 * Theme store (docs/THEMES-SPEC.md §2). The account's choice (`session.prefs`) decides the look;
 * signed out, the last choice kept in localStorage does. Paints `data-theme` / `data-scheme` on the
 * root, the theme-color and color-scheme metas, and writes the copy the no-flash script in app.html
 * reads before first paint.
 */
import type { UserPreferences } from "@soundbucket/api";
import { session } from "$lib/auth/session.svelte";

export type ThemeName = "modern" | "classic";
/** What the account picked; `system` follows the device. */
export type SchemeChoice = "light" | "dark" | "system";
export interface ThemeChoice {
  theme: ThemeName;
  scheme: SchemeChoice;
}

export const THEME_STORAGE_KEY = "sb.theme";
const DARK_QUERY = "(prefers-color-scheme: dark)";
const DEFAULT: ThemeChoice = { theme: "modern", scheme: "system" };
/** The browser chrome colour per look: the top bar in Classic, the page background in Modern. */
const THEME_COLOR: Record<"modern" | "classic-light" | "classic-dark", string> = {
  modern: "#0f1014",
  "classic-light": "#c2570c",
  "classic-dark": "#212121",
};

/** A choice from the saved account preferences; missing keys are the defaults. */
export function choiceFromPrefs(prefs: UserPreferences): ThemeChoice {
  return { theme: prefs.theme ?? DEFAULT.theme, scheme: prefs.classicScheme ?? DEFAULT.scheme };
}

/** The copy saved on this device, or the default when it is missing or unreadable. */
export function readStoredChoice(): ThemeChoice {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(THEME_STORAGE_KEY) ?? "null");
    if (typeof raw !== "object" || raw === null) return DEFAULT;
    const { theme, scheme } = raw as Record<string, unknown>;
    return {
      // "gmusic" is the id saved on this device before the rename.
      theme: theme === "classic" || theme === "gmusic" ? "classic" : "modern",
      scheme: scheme === "light" || scheme === "dark" ? scheme : "system",
    };
  } catch {
    return DEFAULT;
  }
}

class ThemeStore {
  theme = $state<ThemeName>(DEFAULT.theme);
  scheme = $state<SchemeChoice>(DEFAULT.scheme);
  /** The device's current preference; `system` resolves through it. */
  systemDark = $state(true);

  /** The scheme on screen: `system` resolved against the device. */
  get resolved(): "light" | "dark" {
    if (this.scheme === "system") return this.systemDark ? "dark" : "light";
    return this.scheme;
  }

  /** Take a choice (the account's, the offline snapshot or the stored copy). */
  adopt(choice: ThemeChoice): void {
    this.theme = choice.theme;
    this.scheme = choice.scheme;
  }

  /** Write the attributes, metas and stored copy for the current choice. */
  paint(): void {
    const root = document.documentElement;
    root.dataset.theme = this.theme;
    const dark = this.resolved === "dark";
    if (this.theme === "classic") root.dataset.scheme = dark ? "dark" : "light";
    else delete root.dataset.scheme;

    const color =
      this.theme === "modern"
        ? THEME_COLOR.modern
        : THEME_COLOR[dark ? "classic-dark" : "classic-light"];
    document.querySelector('meta[name="theme-color"]')?.setAttribute("content", color);
    document
      .querySelector('meta[name="color-scheme"]')
      ?.setAttribute("content", this.theme === "classic" ? this.resolved : "dark");

    try {
      localStorage.setItem(
        THEME_STORAGE_KEY,
        JSON.stringify({ theme: this.theme, scheme: this.scheme }),
      );
    } catch {
      // storage unavailable: the look still applies for this visit
    }
  }
}

export const theme = new ThemeStore();

/** Where the choice comes from right now: the account, else the offline snapshot, else this device. */
function currentChoice(): ThemeChoice {
  if (session.me) return choiceFromPrefs(session.prefs);
  if (session.offlineUser) return choiceFromPrefs(session.offlinePrefs);
  return readStoredChoice();
}

/**
 * Keep the theme in step with the session and the device's scheme. Call once from the root layout
 * (inside an effect); returns the cleanup.
 */
export function startTheme(): () => void {
  const mq = typeof matchMedia === "function" ? matchMedia(DARK_QUERY) : null;
  const onChange = (e: MediaQueryListEvent) => {
    theme.systemDark = e.matches;
  };
  if (mq) {
    theme.systemDark = mq.matches;
    mq.addEventListener("change", onChange);
  }
  const stop = $effect.root(() => {
    $effect(() => {
      theme.adopt(currentChoice());
    });
    $effect(() => {
      theme.paint();
    });
  });
  return () => {
    mq?.removeEventListener("change", onChange);
    stop();
  };
}
