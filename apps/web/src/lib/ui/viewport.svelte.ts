/**
 * Width classes (docs/THEMES-SPEC.md §4): phone < 700 px, tablet 700 to 1099 px, desktop >= 1100 px.
 * Layout is done in CSS media queries; this store is only for the few places that must pick a
 * different component (sidebar vs bottom tabs, persistent vs slide-over drawer, player bar).
 */
import { theme } from "$lib/theme.svelte";

export const TABLET_QUERY = "(min-width: 700px)";
export const DESKTOP_QUERY = "(min-width: 1100px)";

class Viewport {
  tablet = $state(false);
  desktop = $state(false);

  /** Follow the window. Call from an effect in the root layout; returns the cleanup. */
  start(): () => void {
    if (typeof matchMedia !== "function") return () => {};
    const tablet = matchMedia(TABLET_QUERY);
    const desktop = matchMedia(DESKTOP_QUERY);
    const sync = () => {
      this.tablet = tablet.matches;
      this.desktop = desktop.matches;
    };
    sync();
    tablet.addEventListener("change", sync);
    desktop.addEventListener("change", sync);
    return () => {
      tablet.removeEventListener("change", sync);
      desktop.removeEventListener("change", sync);
    };
  }
}

export const viewport = new Viewport();

/**
 * Which player the dock shows: the full-width bar (Classic at every width, Modern on the
 * desktop) or the phone-style mini player (Modern on phone and tablet).
 */
export const playerBar = {
  get on(): boolean {
    return theme.theme === "classic" || viewport.desktop;
  },
};
