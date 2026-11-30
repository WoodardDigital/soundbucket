/**
 * "Start radio" (Phase 8b.5): the one menu entry and the one start function every menu and the Liked
 * Songs page share. Radio needs the server, so offline the entry is disabled and says why.
 */
import type { RadioSeed } from "@soundbucket/api";
import { session } from "../auth/session.svelte";
import { musicPlayer } from "../player/music-engine.svelte";
import { toast } from "../ui/toast.svelte";

export const RADIO_OFFLINE_HINT = "Radio needs a connection.";

/** Seed for one track. */
export const trackSeed = (id: string): RadioSeed => ({ type: "track", id });

/** Play a radio from the seed; says why when it cannot. Returns true when it started. */
export async function startRadio(seed: RadioSeed): Promise<boolean> {
  if (session.offline) {
    toast.show(RADIO_OFFLINE_HINT);
    return false;
  }
  try {
    const ok = await musicPlayer.startRadio(seed);
    if (!ok) toast.show("Couldn't find songs for a radio.");
    return ok;
  } catch {
    toast.show("Couldn't start radio. Check your connection.");
    return false;
  }
}

export interface RadioMenuItem {
  label: string;
  icon: string;
  disabled: boolean;
  hint?: string;
  onselect: () => void;
}

/** "Start radio" for a seed. Read it inside a `$derived` so it follows the connection. */
export function radioMenuItem(seed: RadioSeed): RadioMenuItem {
  const offline = session.offline;
  return {
    label: "Start radio",
    icon: "radio",
    disabled: offline,
    ...(offline ? { hint: RADIO_OFFLINE_HINT } : {}),
    onselect: () => void startRadio(seed),
  };
}
