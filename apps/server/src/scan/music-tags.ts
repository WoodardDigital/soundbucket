/** Pure normalisation of ffprobe tags (any container spelling) into `TrackTags`. */
import { parseGenres } from "./music-genres.js";

export interface TrackTags {
  title: string | null;
  /** Display string; several NUL-separated values are joined with `;`. */
  artist: string | null;
  /** Explicit multi-value ARTISTS tag (TXXX:ARTISTS, Vorbis ARTISTS, iTunes ARTISTS), if any. */
  artists: string[] | null;
  albumArtist: string | null;
  album: string | null;
  track: number | null;
  disc: number | null;
  year: number | null;
  compilation: boolean;
  artistSort: string | null;
  albumArtistSort: string | null;
  mbidRelease: string | null;
  mbidReleaseGroup: string | null;
  mbidRecording: string | null;
  mbidArtist: string | null;
  mbidAlbumArtist: string | null;
  /** Cleaned, de-duplicated genre names in tag order (see `parseGenres`). */
  genres: string[];
}

/**
 * Version of the tag set stored per track. A track stored with an older one is re-probed on the
 * next scan, which fills in what the newer version reads. 1 = no genres. 2 = genres.
 */
export const TAGS_VERSION = 2;

export const emptyTags = (): TrackTags => ({
  title: null,
  artist: null,
  artists: null,
  albumArtist: null,
  album: null,
  track: null,
  disc: null,
  year: null,
  compilation: false,
  artistSort: null,
  albumArtistSort: null,
  mbidRelease: null,
  mbidReleaseGroup: null,
  mbidRecording: null,
  mbidArtist: null,
  mbidAlbumArtist: null,
  genres: [],
});

/** Lower-case and drop everything that is not a letter or digit (`MusicBrainz Album Id` -> `musicbrainzalbumid`). */
export const tagKey = (k: string): string => k.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");

/** Canonical tag -> accepted normalised keys, most preferred first. */
const ALIASES: Record<string, string[]> = {
  title: ["title"],
  artist: ["artist"],
  artists: ["artists", "txxxartists", "itunesartists", "comappleitunesartists"],
  albumArtist: ["albumartist"],
  album: ["album"],
  track: ["track", "tracknumber"],
  disc: ["disc", "discnumber", "partofaset"],
  date: ["date", "year", "originaldate"],
  compilation: ["compilation", "itunescompilation", "cpil"],
  artistSort: ["artistsort"],
  albumArtistSort: ["albumartistsort"],
  mbidRelease: ["musicbrainzalbumid"],
  mbidReleaseGroup: ["musicbrainzreleasegroupid"],
  mbidRecording: ["musicbrainzrecordingid"],
  mbidArtist: ["musicbrainzartistid"],
  mbidAlbumArtist: ["musicbrainzalbumartistid"],
  genre: ["genre", "genres", "txxxgenre"],
};

const MAX_VALUE = 500;

/** First non-empty value (a NUL separates repeated values), trimmed and capped. */
function cleanValue(raw: string | undefined): string | null {
  if (raw === undefined) return null;
  for (const part of raw.split("\u0000")) {
    const v = part.trim();
    if (v) return v.slice(0, MAX_VALUE);
  }
  return null;
}

/** Every non-empty NUL-separated value, trimmed and capped. */
function cleanList(raw: string | undefined): string[] {
  if (raw === undefined) return [];
  return raw
    .split("\u0000")
    .map((p) => p.trim().slice(0, MAX_VALUE))
    .filter(Boolean);
}

const positiveInt = (v: string | null): number | null => {
  if (!v) return null;
  const m = /^\s*(\d+)/.exec(v);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
};

const yearOf = (v: string | null): number | null => {
  const m = v ? /^(\d{4})/.exec(v) : null;
  return m ? Number(m[1]) : null;
};

const truthy = (v: string | null): boolean =>
  v !== null && ["1", "true", "yes"].includes(v.toLowerCase());

export const MBID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The first (leading) id of a list such as `a/b` or `a;b`; null unless it is a valid MBID. */
const firstId = (v: string | null): string | null => {
  const id = v
    ?.split(/[;/,\s]+/)[0]
    ?.trim()
    .toLowerCase();
  return id && MBID.test(id) ? id : null;
};

/**
 * `tags` has any key spelling (probe lower-cases them already; format tags have been merged over
 * stream tags by the probe). Repeated spellings of one tag: the preferred alias, then the first.
 */
export function normalizeTags(tags: Record<string, string>): TrackTags {
  const byKey = new Map<string, string>();
  for (const [k, v] of Object.entries(tags)) {
    const nk = tagKey(k);
    if (!byKey.has(nk)) byKey.set(nk, v);
  }
  const get = (canon: string): string | null => {
    for (const alias of ALIASES[canon] ?? []) {
      const v = cleanValue(byKey.get(alias));
      if (v !== null) return v;
    }
    return null;
  };
  /** The raw value (NULs intact) of the first alias that has a non-blank one. */
  const getRaw = (canon: string): string | undefined => {
    for (const alias of ALIASES[canon] ?? []) {
      const v = byKey.get(alias);
      if (v !== undefined && v.trim() !== "") return v;
    }
    return undefined;
  };
  const getList = (canon: string): string[] => {
    for (const alias of ALIASES[canon] ?? []) {
      const v = cleanList(byKey.get(alias));
      if (v.length > 0) return v;
    }
    return [];
  };
  const artistValues = getList("artist");
  const artistsValues = getList("artists");
  return {
    title: get("title"),
    artist: artistValues.length > 0 ? artistValues.join(";") : null,
    artists: artistsValues.length > 0 ? artistsValues : null,
    albumArtist: get("albumArtist"),
    album: get("album"),
    track: positiveInt(get("track")),
    disc: positiveInt(get("disc")),
    year: yearOf(get("date")),
    compilation: truthy(get("compilation")),
    artistSort: get("artistSort"),
    albumArtistSort: get("albumArtistSort"),
    mbidRelease: firstId(get("mbidRelease")),
    mbidReleaseGroup: firstId(get("mbidReleaseGroup")),
    mbidRecording: firstId(get("mbidRecording")),
    mbidArtist: firstId(get("mbidArtist")),
    mbidAlbumArtist: firstId(get("mbidAlbumArtist")),
    genres: parseGenres(getRaw("genre")),
  };
}

/** Format tags win over stream tags (Ogg, Opus and some FLAC keep theirs on the stream). */
export function mergeTagSources(
  format: Record<string, string>,
  stream: Record<string, string>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(stream)) out[k.toLowerCase()] = v;
  for (const [k, v] of Object.entries(format)) out[k.toLowerCase()] = v;
  return out;
}
