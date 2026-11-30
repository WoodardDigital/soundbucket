/**
 * Pure metadata merge for one album (`PHASE3-SPEC.md` 3a.6): tags win, folder and file names fill
 * gaps. Votes: the most common non-empty value wins, ties go to the first track in play order.
 */
import { basename, naturalCompare, stripExtension } from "./keys.js";
import { sortTitle } from "./metadata.js";
import type { AlbumHints } from "./music-group.js";
import { normName, parseTrackName } from "./music-names.js";
import type { TrackTags } from "./music-tags.js";

export const VARIOUS_ARTISTS = "Various Artists";
export const UNKNOWN_ARTIST = "Unknown Artist";
export const UNKNOWN_ALBUM = "Unknown Album";

export interface MergeTrackInput {
  /** Relative key (natural order tie-break and filename fallbacks). */
  rel: string;
  tags: TrackTags;
  /** Disc number from a merged disc folder name. */
  discFolder: number | null;
}

export interface ArtistInfo {
  name: string;
  sortName: string;
  mbid: string | null;
}

export interface TrackRecord {
  rel: string;
  disc: number;
  number: number | null;
  title: string;
  sortTitle: string;
  artists: ArtistInfo[];
  mbidRecording: string | null;
  genres: string[];
}

export interface AlbumRecord {
  title: string;
  sortTitle: string;
  albumArtist: ArtistInfo;
  year: number | null;
  compilation: boolean;
  /** `compilation` or null (enrichment may fill the rest). */
  type: "compilation" | null;
  discCount: number;
  mbidRelease: string | null;
  mbidReleaseGroup: string | null;
  /** In play order. */
  tracks: TrackRecord[];
}

/** `The Beatles` -> `beatles`, diacritics folded. No "Last, First" inversion. */
export const artistSortName = (name: string): string => sortTitle(name);

/**
 * Version of the merge rules that decide what gets stored for an album (currently: how artist
 * values are split). Stored per album; a rescan re-merges albums stored with an older version.
 * 1 = split on `;` only. 2 = also `/` when a part is a known artist, and the explicit ARTISTS tag.
 */
export const MERGE_VERSION = 2;

/**
 * `;` (and NUL, the ID3v2.4 multi-value separator) always separate artists. `/` separates them
 * (with or without spaces around it) only when at least one part is in `known` (normalised names:
 * artists already in the library, the album artist, whole artists elsewhere in the scan), so
 * `AC/DC` stays whole. `,`, `&` and `feat.` never split (Earth, Wind & Fire; Simon & Garfunkel).
 */
export function splitArtists(raw: string | null, known?: ReadonlySet<string>): string[] {
  if (!raw) return [];
  return dedupeNames(splitHard(raw), known);
}

/** The separators that always split: `;` and NUL. */
const splitHard = (s: string): string[] => s.split(";").flatMap((p) => p.split("\u0000"));

function dedupeNames(parts: readonly string[], known?: ReadonlySet<string>): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (n: string) => {
    const k = normName(n);
    if (n && !seen.has(k)) {
      seen.add(k);
      out.push(n);
    }
  };
  for (const part of parts) {
    const n = part.trim();
    if (n.includes("/") && known) {
      const sub = n
        .split("/")
        .map((s) => s.trim())
        .filter(Boolean);
      if (sub.length > 1 && sub.some((s) => known.has(normName(s)))) {
        for (const s of sub) push(s);
        continue;
      }
    }
    push(n);
  }
  return out;
}

/** A file's artists: its explicit multi-value ARTISTS tag when present, else the split display string. */
export function trackArtistNames(
  tags: Pick<TrackTags, "artist" | "artists">,
  known?: ReadonlySet<string>,
): string[] {
  if (tags.artists && tags.artists.length > 0) {
    const names = dedupeNames(tags.artists.flatMap(splitHard), known);
    if (names.length > 0) return names;
  }
  return splitArtists(tags.artist, known);
}

/** Normalised whole artist names a file carries (split on `;`/NUL only), for the scan-wide known set. */
export function wholeArtistKeys(
  tags: Pick<TrackTags, "artist" | "artists" | "albumArtist">,
): string[] {
  const raw = [tags.artist, tags.albumArtist, ...(tags.artists ?? [])];
  return raw.flatMap((r) => splitArtists(r).map(normName));
}

function vote<T>(
  values: (T | null | undefined)[],
  key: (v: T) => string = (v) => String(v),
): T | null {
  const counts = new Map<string, { v: T; n: number; first: number }>();
  values.forEach((v, i) => {
    if (v === null || v === undefined) return;
    const k = key(v);
    const c = counts.get(k);
    if (c) c.n++;
    else counts.set(k, { v, n: 1, first: i });
  });
  let best: { v: T; n: number; first: number } | null = null;
  for (const c of counts.values()) {
    if (!best || c.n > best.n || (c.n === best.n && c.first < best.first)) best = c;
  }
  return best ? best.v : null;
}

const majority = (n: number, total: number) => n * 2 > total;

interface Prepared {
  input: MergeTrackInput;
  disc: number;
  number: number | null;
  title: string;
}

function prepare(t: MergeTrackInput): Prepared {
  const name = parseTrackName(stripExtension(basename(t.rel)));
  const number = t.tags.track ?? (name.number && name.number > 0 ? name.number : null);
  const disc = t.tags.disc ?? name.disc ?? t.discFolder ?? 1;
  const title = t.tags.title ?? (name.title || stripExtension(basename(t.rel)));
  return { input: t, disc, number, title };
}

/** `(disc, number)`; per disc numbered tracks first, then unnumbered, ties by natural key. */
export function playOrder<T extends { disc: number; number: number | null; rel: string }>(
  tracks: T[],
): T[] {
  return [...tracks].sort((a, b) => {
    if (a.disc !== b.disc) return a.disc - b.disc;
    if ((a.number === null) !== (b.number === null)) return a.number === null ? 1 : -1;
    if (a.number !== null && b.number !== null && a.number !== b.number) return a.number - b.number;
    return naturalCompare(a.rel, b.rel);
  });
}

/**
 * `knownArtists`: normalised names of artists already in the library or seen whole elsewhere in
 * the scan batch; the album's own album-artist tags are added here.
 */
export function mergeAlbum(
  tracksIn: MergeTrackInput[],
  hints: AlbumHints,
  knownArtists: ReadonlySet<string> = new Set(),
): AlbumRecord {
  const prepared = playOrder(
    tracksIn.map((t) => {
      const p = prepare(t);
      return { ...p, disc: p.disc, number: p.number, rel: t.rel };
    }),
  );
  const total = prepared.length;
  const tagsOf = (p: Prepared) => p.input.tags;
  const known = new Set(knownArtists);
  for (const p of prepared) {
    for (const a of splitArtists(tagsOf(p).albumArtist)) known.add(normName(a));
  }

  const title =
    vote(
      prepared.map((p) => tagsOf(p).album),
      normName,
    ) ??
    hints.title ??
    UNKNOWN_ALBUM;

  // --- album artist -------------------------------------------------------------------------
  const withAlbumArtist = prepared.filter((p) => tagsOf(p).albumArtist);
  const compilationFlag = majority(prepared.filter((p) => tagsOf(p).compilation).length, total);
  const primaryOf = (p: Prepared): string | null => {
    const first = trackArtistNames(tagsOf(p), known)[0];
    return first ?? null;
  };
  const primaries = prepared.map(primaryOf);
  const tagged = primaries.filter((x): x is string => x !== null);
  const distinct = new Set(tagged.map(normName));
  let albumArtistName: string;
  let variousByRule = false;
  if (majority(withAlbumArtist.length, total)) {
    albumArtistName = vote(
      withAlbumArtist.map((p) => tagsOf(p).albumArtist),
      normName,
    ) as string;
  } else if (compilationFlag) {
    albumArtistName = VARIOUS_ARTISTS;
    variousByRule = true;
  } else if (tagged.length === 0) {
    albumArtistName = hints.artist ?? UNKNOWN_ARTIST;
  } else if (distinct.size === 1) {
    albumArtistName = tagged[0] as string;
  } else {
    const common = vote(tagged, normName) as string;
    if (hints.artist && normName(hints.artist) === normName(common)) albumArtistName = common;
    else {
      albumArtistName = VARIOUS_ARTISTS;
      variousByRule = true;
    }
  }
  const albumArtistKey = normName(albumArtistName);
  const compilation =
    compilationFlag || variousByRule || albumArtistKey === normName(VARIOUS_ARTISTS);
  const albumArtistSortTag = vote(
    prepared
      .filter((p) => normName(tagsOf(p).albumArtist ?? "") === albumArtistKey)
      .map((p) => tagsOf(p).albumArtistSort),
  );
  const albumArtist: ArtistInfo = {
    name: albumArtistName,
    sortName: albumArtistSortTag ?? artistSortName(albumArtistName),
    mbid: vote(prepared.map((p) => tagsOf(p).mbidAlbumArtist)),
  };

  const tracks: TrackRecord[] = prepared.map((p) => {
    const t = tagsOf(p);
    const names = trackArtistNames(t, known);
    const artists: ArtistInfo[] =
      names.length === 0
        ? [albumArtist]
        : names.map((n) => {
            if (normName(n) === albumArtistKey) return albumArtist;
            return {
              name: n,
              sortName: names.length === 1 && t.artistSort ? t.artistSort : artistSortName(n),
              mbid: names.length === 1 ? t.mbidArtist : null,
            };
          });
    return {
      rel: p.input.rel,
      disc: p.disc,
      number: p.number,
      title: p.title,
      sortTitle: sortTitle(p.title),
      artists,
      mbidRecording: t.mbidRecording,
      genres: t.genres,
    };
  });

  return {
    title,
    sortTitle: sortTitle(title),
    albumArtist,
    year: vote(prepared.map((p) => tagsOf(p).year)) ?? hints.year ?? null,
    compilation,
    type: compilation ? "compilation" : null,
    discCount: new Set(tracks.map((t) => t.disc)).size,
    mbidRelease: vote(prepared.map((p) => tagsOf(p).mbidRelease)),
    mbidReleaseGroup: vote(prepared.map((p) => tagsOf(p).mbidReleaseGroup)),
    tracks,
  };
}
