/**
 * Pure parsing of a genre tag into clean genre names.
 *
 * Rules, in order:
 * 1. `;` and NUL (the ID3v2.4 multi-value separator) always separate genres.
 * 2. ID3v1 numbers (`17`, `(17)`, `(17)(18)`) become the standard genre name (list 0-125); an
 *    unknown number or a `(RX)`/`(CR)` code is dropped. `(4)Eurodisco` keeps the text after it.
 * 3. `/` and `,` separate genres only when it is clearly a list: every part is at least 3
 *    characters, and (for `,`) no part starts with `&` or `and`. So `Rock/Pop` and `Rock, Pop`
 *    split, while `AC/DC`, `N/A` and `Folk, World, & Country` stay whole. `&` and `+` never split
 *    (`Drum & Bass`, `R&B`, `Jazz+Funk`).
 * 4. Whitespace is collapsed, placeholders such as `Unknown` are dropped, names are capped at
 *    `MAX_GENRE_LENGTH` characters, duplicates (ignoring case and accents) are dropped, and a track
 *    keeps at most `MAX_GENRES_PER_TRACK` genres.
 */
import { normName } from "./music-names.js";

export const MAX_GENRE_LENGTH = 60;
export const MAX_GENRES_PER_TRACK = 8;
/** Bounds the work a hostile tag can cause. */
const MAX_RAW_LENGTH = 2000;

/** ID3v1 genres 0-79 plus the Winamp extensions 80-125. */
export const ID3V1_GENRES: readonly string[] = [
  "Blues",
  "Classic Rock",
  "Country",
  "Dance",
  "Disco",
  "Funk",
  "Grunge",
  "Hip-Hop",
  "Jazz",
  "Metal",
  "New Age",
  "Oldies",
  "Other",
  "Pop",
  "R&B",
  "Rap",
  "Reggae",
  "Rock",
  "Techno",
  "Industrial",
  "Alternative",
  "Ska",
  "Death Metal",
  "Pranks",
  "Soundtrack",
  "Euro-Techno",
  "Ambient",
  "Trip-Hop",
  "Vocal",
  "Jazz+Funk",
  "Fusion",
  "Trance",
  "Classical",
  "Instrumental",
  "Acid",
  "House",
  "Game",
  "Sound Clip",
  "Gospel",
  "Noise",
  "Alternative Rock",
  "Bass",
  "Soul",
  "Punk",
  "Space",
  "Meditative",
  "Instrumental Pop",
  "Instrumental Rock",
  "Ethnic",
  "Gothic",
  "Darkwave",
  "Techno-Industrial",
  "Electronic",
  "Pop-Folk",
  "Eurodance",
  "Dream",
  "Southern Rock",
  "Comedy",
  "Cult",
  "Gangsta",
  "Top 40",
  "Christian Rap",
  "Pop/Funk",
  "Jungle",
  "Native American",
  "Cabaret",
  "New Wave",
  "Psychedelic",
  "Rave",
  "Showtunes",
  "Trailer",
  "Lo-Fi",
  "Tribal",
  "Acid Punk",
  "Acid Jazz",
  "Polka",
  "Retro",
  "Musical",
  "Rock & Roll",
  "Hard Rock",
  "Folk",
  "Folk-Rock",
  "National Folk",
  "Swing",
  "Fast Fusion",
  "Bebop",
  "Latin",
  "Revival",
  "Celtic",
  "Bluegrass",
  "Avantgarde",
  "Gothic Rock",
  "Progressive Rock",
  "Psychedelic Rock",
  "Symphonic Rock",
  "Slow Rock",
  "Big Band",
  "Chorus",
  "Easy Listening",
  "Acoustic",
  "Humour",
  "Speech",
  "Chanson",
  "Opera",
  "Chamber Music",
  "Sonata",
  "Symphony",
  "Booty Bass",
  "Primus",
  "Porn Groove",
  "Satire",
  "Slow Jam",
  "Club",
  "Tango",
  "Samba",
  "Folklore",
  "Ballad",
  "Power Ballad",
  "Rhythmic Soul",
  "Freestyle",
  "Duet",
  "Punk Rock",
  "Drum Solo",
  "A Cappella",
  "Euro-House",
  "Dance Hall",
];

const PLACEHOLDERS = new Set(["unknown", "n/a", "none", "undefined", "null", "genre", "other"]);
const MIN_PART = 3;

/** `(17)(18)Rock` -> ids and the text after them. */
const ID3_LEADING = /^((?:\(\d{1,3}\))+)(.*)$/;
const ID3_CODE = /^\((?:RX|CR)\)$/i;

/** One separated value to names: numbers resolved, codes and placeholders dropped. */
function resolveValue(part: string): string[] {
  const p = part.replace(/\s+/g, " ").trim();
  if (!p) return [];
  const lead = ID3_LEADING.exec(p);
  if (lead) {
    const rest = (lead[2] ?? "").trim();
    if (rest) return [rest];
    return [...(lead[1] ?? "").matchAll(/\((\d{1,3})\)/g)].flatMap((m) => {
      const name = ID3V1_GENRES[Number(m[1])];
      return name ? [name] : [];
    });
  }
  if (ID3_CODE.test(p)) return [];
  if (/^\d{1,3}$/.test(p)) {
    const name = ID3V1_GENRES[Number(p)];
    return name ? [name] : [];
  }
  return [p];
}

/** Split on `sep` only when it is clearly a list of genre names (rule 3). */
function softSplit(value: string, sep: "/" | ","): string[] {
  if (!value.includes(sep)) return [value];
  const parts = value
    .split(sep)
    .map((s) => s.trim())
    .filter(Boolean);
  if (parts.length < 2) return [value];
  // A bare ID3 number (`17/Rock`) is short but still clearly a list item.
  if (parts.some((s) => s.length < MIN_PART && !/^\d{1,3}$/.test(s))) return [value];
  if (sep === "," && parts.some((s) => /^(?:&|and\b)/i.test(s))) return [value];
  return parts;
}

/** Genre names of a raw tag value (see the module comment for the rules). */
export function parseGenres(raw: string | null | undefined): string[] {
  if (!raw) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  const hardParts = raw
    .slice(0, MAX_RAW_LENGTH)
    .split("\u0000")
    .flatMap((p) => p.split(";"));
  for (const hard of hardParts) {
    for (const part of resolveValue(hard)) {
      // A resolved ID3 name such as `Pop/Funk` is a whole name; only free text is split further.
      const listed = ID3V1_GENRES.includes(part) ? [part] : softSplit(part, "/");
      for (const piece of listed.flatMap((x) =>
        ID3V1_GENRES.includes(x) ? [x] : softSplit(x, ","),
      )) {
        // Numbers inside a list (`17/Rock`) are resolved too.
        for (const name of resolveValue(piece)) {
          const display = name.slice(0, MAX_GENRE_LENGTH).trim();
          const key = normName(display);
          if (!/[\p{L}\p{N}]/u.test(key) || PLACEHOLDERS.has(key) || seen.has(key)) continue;
          seen.add(key);
          out.push(display);
          if (out.length >= MAX_GENRES_PER_TRACK) return out;
        }
      }
    }
  }
  return out;
}

// --- MusicBrainz genres -----------------------------------------------------------------------------

const MB_MAX_GENRES = 5;
const MB_EXCEPTIONS: Record<string, string> = {
  "r&b": "R&B",
  edm: "EDM",
  idm: "IDM",
  uk: "UK",
  us: "US",
  ebm: "EBM",
  dnb: "DnB",
  "j-pop": "J-Pop",
  "k-pop": "K-Pop",
  "lo-fi": "Lo-Fi",
  "hip hop": "Hip Hop",
  ccm: "CCM",
};
const MB_SMALL = new Set(["and", "of", "n"]);

/** A MusicBrainz genre name (lower case) as a display name: `post-punk` -> `Post-Punk`. */
export function mbGenreDisplay(name: string): string {
  const clean = name.replace(/\s+/g, " ").trim();
  const exact = MB_EXCEPTIONS[clean.toLowerCase()];
  if (exact) return exact;
  let first = true;
  return clean
    .split(/([ -])/)
    .map((w) => {
      if (w === " " || w === "-" || w === "") return w;
      const lower = w.toLowerCase();
      const wasFirst = first;
      first = false;
      const known = MB_EXCEPTIONS[lower];
      if (known) return known;
      if (!wasFirst && MB_SMALL.has(lower)) return lower;
      return lower.charAt(0).toUpperCase() + lower.slice(1);
    })
    .join("");
}

/** MusicBrainz `genres` (name, vote count) to at most five clean display names, most voted first. */
export function pickMbGenres(list: unknown): string[] {
  const rows = (Array.isArray(list) ? (list as { name?: unknown; count?: unknown }[]) : [])
    .filter(
      (g): g is { name: string; count: number } =>
        typeof g?.name === "string" && typeof g.count === "number" && g.count >= 1,
    )
    .sort((a, b) => b.count - a.count || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .slice(0, MB_MAX_GENRES)
    .map((g) => mbGenreDisplay(g.name));
  return parseGenres(rows.join(";"));
}
