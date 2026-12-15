/** What the "Add to row" picker offers for a search text: fixed screens and libraries locally, the rest via the API. */
import type { Pin } from "@soundbucket/api";
import { api } from "$lib/api/client";
import { FIXED_PINS } from "./layout";

export interface PickerEntry {
  pin: Pin;
  label: string;
  sub: string;
}

const has = (hay: string, needle: string) => hay.toLowerCase().includes(needle.toLowerCase());

/** Entries that need no request: Liked songs, the fixed views and the member's libraries. */
export function localEntries(
  q: string,
  libraries: { id: string; name: string; kind: string }[],
): PickerEntry[] {
  const term = q.trim();
  const fixed = FIXED_PINS.filter((f) => !term || has(f.label, term)).map((f) => ({
    pin: f.pin,
    label: f.label,
    sub: f.pin.type === "liked" ? "Playlist" : "Screen",
  }));
  const libs = libraries
    .filter((l) => !term || has(l.name, term))
    .map((l) => ({
      pin: { type: "library", id: l.id } as Pin,
      label: l.name,
      sub: "Library",
    }));
  return [...fixed, ...libs];
}

/** Books, podcasts, albums, artists, playlists and genres matching `q` (two letters or more). */
export async function searchEntries(q: string, signal?: AbortSignal): Promise<PickerEntry[]> {
  const term = q.trim();
  if (term.length < 2) return [];
  const settle = <T>(p: Promise<T>): Promise<T | null> => p.catch(() => null);
  const [books, music, pods] = await Promise.all([
    settle(api.items({ q: term, limit: 6, layout: "all" }, signal)),
    settle(api.musicSearch(term, 6, signal)),
    settle(api.podcastSearch(term, 6, signal)),
  ]);
  const out: PickerEntry[] = [];
  for (const b of books?.items ?? []) {
    out.push({
      pin: { type: "book", id: b.id },
      label: b.title,
      sub: `Book${b.authors[0] ? ` · ${b.authors[0].name}` : ""}`,
    });
  }
  for (const p of pods?.podcasts ?? []) {
    out.push({ pin: { type: "podcast", id: p.id }, label: p.title, sub: "Podcast" });
  }
  for (const a of music?.albums ?? []) {
    out.push({
      pin: { type: "album", id: a.id },
      label: a.title,
      sub: `Album · ${a.albumArtist.name}`,
    });
  }
  for (const a of music?.artists ?? []) {
    out.push({ pin: { type: "artist", id: a.id }, label: a.name, sub: "Artist" });
  }
  for (const p of music?.playlists ?? []) {
    if (p.kind === "liked") continue;
    out.push({ pin: { type: "playlist", id: p.id }, label: p.name, sub: "Playlist" });
  }
  for (const g of music?.genres ?? []) {
    out.push({ pin: { type: "genre", id: g.id }, label: g.name, sub: "Genre" });
  }
  return out;
}
