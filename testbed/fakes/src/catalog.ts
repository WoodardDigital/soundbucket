import { readFileSync } from "node:fs";

export interface Artist {
  mbid: string;
  name: string;
  sortName: string;
}
export interface Track {
  title: string;
  seconds: number;
}
export interface Album {
  /** Release-group MBID. */
  mbid: string;
  releaseMbid: string;
  title: string;
  artistMbid: string;
  year: number;
  type: string;
  genres: string[];
  tracks: Track[];
  state: "seeded" | "requestable";
}
export interface Audiobook {
  asin: string;
  title: string;
  author: string;
  narrator: string;
  seconds: number;
  year?: number;
  summary: string;
  series?: { name: string; position: string };
  chapters?: { title: string; startMs: number }[];
}
export interface PodcastEpisode {
  guid: string;
  title: string;
  pubDate: string;
  seconds: number;
}
export interface Podcast {
  id: string;
  title: string;
  author: string;
  itunesId: number;
  description: string;
  episodes: PodcastEpisode[];
}
export interface GoogleSeedFile {
  /** Path below the folder it is seeded into; intermediate folders are created. */
  path: string;
  kind: "music" | "audiobook" | "podcast";
  album?: string;
  track?: number;
  asin?: string;
  podcast?: string;
  guid?: string;
}
export interface GoogleSeed {
  account: { email: string; displayName: string; permissionId: string };
  serviceAccountEmail: string;
  rootFolder: { id: string; name: string };
  files: GoogleSeedFile[];
  sharedDrive: {
    id: string;
    name: string;
    folder: { id: string; name: string };
    files: GoogleSeedFile[];
  };
}
export interface Catalog {
  /** Optional: without it /google/* answers 404. */
  google?: GoogleSeed;
  artists: Artist[];
  albums: Album[];
  audiobooks: Audiobook[];
  podcasts: Podcast[];
}

export function loadCatalog(path: string): Catalog {
  const c = JSON.parse(readFileSync(path, "utf8")) as Partial<Catalog>;
  const cat: Catalog = {
    ...(c.google ? { google: c.google } : {}),
    artists: c.artists ?? [],
    albums: c.albums ?? [],
    audiobooks: c.audiobooks ?? [],
    podcasts: c.podcasts ?? [],
  };
  for (const a of cat.albums) {
    if (!cat.artists.some((x) => x.mbid === a.artistMbid)) {
      throw new Error(`catalog: album ${a.title} names unknown artist ${a.artistMbid}`);
    }
  }
  return cat;
}

export const artistOf = (cat: Catalog, a: Album): Artist => {
  const r = cat.artists.find((x) => x.mbid === a.artistMbid);
  if (!r) throw new Error("unknown artist");
  return r;
};

/** Lower-case and drop everything that is not a letter or digit. */
export const norm = (s: string): string => s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");

/** A path segment that is safe in an S3 key and a Lidarr path. */
export const safeSegment = (s: string): string => s.replace(/[\\/:*?"<>|]/g, "_").trim();

/** `<Artist>/<Album> (<year>)/` */
export const albumFolder = (cat: Catalog, a: Album): string =>
  `${safeSegment(artistOf(cat, a).name)}/${safeSegment(a.title)} (${a.year})/`;

export const trackFileName = (a: Album, i: number): string =>
  `${String(i + 1).padStart(2, "0")} - ${safeSegment(a.tracks[i]?.title ?? "")}.mp3`;
