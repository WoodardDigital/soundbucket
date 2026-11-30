/**
 * The Music page's choices that should outlive leaving it: the library picker and the album and
 * song sorts. Kept in sessionStorage (per tab, survives a reload), not the URL, so the section
 * tabs' own links stay plain. The Overview/Artists/Songs choice already lives in ?tab=.
 */
const KEY = "sb.music.view";

export interface MusicView {
  /** A library id, or null for "All libraries"; undefined when never chosen. */
  library?: string | null;
  songSort?: string;
  albumSort?: string;
}

export function readMusicView(): MusicView {
  try {
    const raw = sessionStorage.getItem(KEY);
    const v: unknown = raw ? JSON.parse(raw) : null;
    if (!v || typeof v !== "object") return {};
    const o = v as Record<string, unknown>;
    const out: MusicView = {};
    if (o.library === null || typeof o.library === "string") out.library = o.library;
    if (typeof o.songSort === "string") out.songSort = o.songSort;
    if (typeof o.albumSort === "string") out.albumSort = o.albumSort;
    return out;
  } catch {
    return {};
  }
}

export function writeMusicView(patch: MusicView): void {
  try {
    sessionStorage.setItem(KEY, JSON.stringify({ ...readMusicView(), ...patch }));
  } catch {
    // storage blocked: the choice just lasts until the page is left
  }
}

/** A stored sort if it is still one of the offered ones. */
export function pickSort<K extends string>(
  stored: string | undefined,
  allowed: readonly K[],
  fallback: K,
): K {
  return allowed.find((k) => k === stored) ?? fallback;
}
