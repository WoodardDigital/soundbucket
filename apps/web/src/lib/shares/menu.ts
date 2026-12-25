/**
 * The "Share a clip" entry every menu and page shares: one label, one icon, hidden when the server
 * has sharing off. Read it inside a `$derived` so it follows the store and the connection.
 */
import { session } from "../auth/session.svelte";
import { type ShareTarget, sharesStore } from "./store.svelte";

export const SHARE_OFFLINE_HINT = "Sharing needs a connection.";

export interface ShareMenuItem {
  label: string;
  icon: string;
  disabled: boolean;
  hint?: string;
  onselect: () => void;
}

/** Sharing is on and the member can see the entry points at all. */
export const canShare = (): boolean => sharesStore.enabled;

/** Sharing a whole playlist is on (the server has sharing on and a playlist size above 0). */
export const canSharePlaylist = (): boolean =>
  sharesStore.enabled && (sharesStore.limits?.maxPlaylistTracks ?? 0) > 0;

/** `[Share playlist]`, or `[]` when playlist sharing is off or the playlist has no songs. */
export function playlistShareMenuItems(target: ShareTarget): ShareMenuItem[] {
  if (!canSharePlaylist() || (target.playlist?.trackCount ?? 0) === 0) return [];
  const offline = session.offline;
  return [
    {
      label: "Share playlist",
      icon: "share",
      disabled: offline,
      ...(offline ? { hint: SHARE_OFFLINE_HINT } : {}),
      onselect: () => sharesStore.open(target),
    },
  ];
}

/** `[item]`, or `[]` when sharing is off: spread it into a menu's items. */
export function shareMenuItems(target: ShareTarget): ShareMenuItem[] {
  if (!sharesStore.enabled) return [];
  const offline = session.offline;
  return [
    {
      label: "Share a clip",
      icon: "share",
      disabled: offline,
      ...(offline ? { hint: SHARE_OFFLINE_HINT } : {}),
      onselect: () => sharesStore.open(target),
    },
  ];
}
