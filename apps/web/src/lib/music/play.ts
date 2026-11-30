/** Start an album from a given track (the up-next context is the album, never the list it was tapped in). */
import type { ContextTile, TrackSummary } from "@soundbucket/api";
import { api } from "../api/client";
import { musicPlayer } from "../player/music-engine.svelte";
import { toast } from "../ui/toast.svelte";

/** Most songs a Shuffle all queue holds: enough for hours, without paging a whole huge library. */
const SHUFFLE_ALL_MAX = 1000;
const SHUFFLE_ALL_PAGE = 200;

/**
 * Shuffle all: queue the library's songs (newest first, up to SHUFFLE_ALL_MAX) as a virtual
 * playlist, shuffled by the engine's own queue. Needs the network.
 */
let shuffling = false;
export async function shuffleAll(libraryId: string | null): Promise<void> {
  if (shuffling) return; // a second tap while the first is still paging
  shuffling = true;
  try {
    const tracks: TrackSummary[] = [];
    let total = Infinity;
    while (tracks.length < Math.min(total, SHUFFLE_ALL_MAX)) {
      const limit = Math.min(SHUFFLE_ALL_PAGE, SHUFFLE_ALL_MAX - tracks.length);
      const r = await api.tracks({
        limit,
        offset: tracks.length,
        sort: "added",
        order: "desc",
        ...(libraryId ? { library: libraryId } : {}),
      });
      total = r.total;
      tracks.push(...r.tracks);
      // A short or empty page is the end, whatever `total` claims.
      if (r.tracks.length < limit) break;
    }
    tracks.length = Math.min(tracks.length, SHUFFLE_ALL_MAX);
    if (tracks.length === 0) {
      toast.show("No songs to shuffle yet.");
      return;
    }
    await musicPlayer.playContext(
      { type: "playlist", id: "shuffle-all", name: "Shuffle all", tracks, virtual: true },
      null,
      { shuffle: true },
    );
  } catch {
    toast.show("Couldn't start shuffle.");
  } finally {
    shuffling = false;
  }
}

/** Play picked songs, in the order given, as a one-off queue (selection mode's Play). */
export async function playTracks(tracks: TrackSummary[]): Promise<void> {
  if (tracks.length === 0) return;
  try {
    await musicPlayer.playContext(
      { type: "playlist", id: "selection", name: "Selected songs", tracks, virtual: true },
      null,
    );
  } catch {
    toast.show("Can't play. Check your connection.");
  }
}

/** Most songs a genre queue holds (equals the track-ids cap, so Play all and Add all agree). */
const GENRE_PLAY_MAX = 500;

/**
 * Play a genre's songs (up to GENRE_PLAY_MAX, in the server's play order) as a virtual playlist,
 * optionally shuffled. Needs the network.
 */
export async function playGenre(
  genreId: string,
  name: string,
  opts: { shuffle: boolean },
): Promise<void> {
  try {
    const tracks: TrackSummary[] = [];
    let total = Infinity;
    while (tracks.length < Math.min(total, GENRE_PLAY_MAX)) {
      const limit = Math.min(200, GENRE_PLAY_MAX - tracks.length);
      const r = await api.genre(genreId, { limit, offset: tracks.length });
      total = r.total;
      tracks.push(...r.tracks);
      if (r.tracks.length < limit) break;
    }
    if (tracks.length === 0) {
      toast.show("No songs in this genre.");
      return;
    }
    await musicPlayer.playContext(
      { type: "playlist", id: `genre-${genreId}`, name, tracks, virtual: true },
      null,
      { shuffle: opts.shuffle },
    );
  } catch {
    toast.show("Couldn't start that genre.");
  }
}

/** Most songs a Liked Songs queue holds (paged 200 at a time, in the order the page shows). */
const LIKED_PLAY_MAX = 1000;

/**
 * Play Liked Songs as the `liked` context (history reports contextType "liked", id "liked"). Pass
 * `tracks` to play exactly what is loaded (offline, or when the page already holds all of them);
 * otherwise the list is read from the server in the given sort. Needs the network unless `tracks`.
 */
export async function playLiked(opts: {
  startId?: string | null;
  shuffle?: boolean;
  sort?: "liked" | "title" | "artist" | "album";
  order?: "asc" | "desc";
  tracks?: TrackSummary[];
}): Promise<void> {
  try {
    let tracks = opts.tracks;
    if (!tracks) {
      tracks = [];
      let total = Infinity;
      while (tracks.length < Math.min(total, LIKED_PLAY_MAX)) {
        const limit = Math.min(200, LIKED_PLAY_MAX - tracks.length);
        const r = await api.listLikes({
          limit,
          offset: tracks.length,
          ...(opts.sort ? { sort: opts.sort } : {}),
          ...(opts.order ? { order: opts.order } : {}),
        });
        total = r.total;
        tracks.push(...r.tracks);
        if (r.tracks.length < limit) break;
      }
    }
    if (tracks.length === 0) {
      toast.show("No liked songs yet.");
      return;
    }
    await musicPlayer.playContext(
      { type: "liked", id: "liked", name: "Liked Songs", tracks },
      opts.startId ?? null,
      opts.shuffle === undefined ? {} : { shuffle: opts.shuffle },
    );
  } catch {
    toast.show("Can't play. Check your connection.");
  }
}

/**
 * Play a Home row's tracks, in the order given, as a virtual playlist named after the row
 * ("Most played this month", "Rediscover"). `startId` begins at that track; null plays from the top.
 */
export async function playHomeTracks(
  rowId: string,
  name: string,
  tracks: TrackSummary[],
  startId: string | null = null,
): Promise<void> {
  if (tracks.length === 0) return;
  try {
    await musicPlayer.playContext(
      { type: "playlist", id: `home-${rowId}`, name, tracks, virtual: true },
      startId,
    );
  } catch {
    toast.show("Can't play. Check your connection.");
  }
}

/** Play a Home "Recently played" tile: an album, a playlist (manual or smart) or Liked Songs. */
export async function playContextTile(tile: ContextTile): Promise<void> {
  if (tile.kind === "album") return playAlbumFrom(tile.id, null);
  if (tile.kind === "liked") return playLiked({});
  try {
    // A smart playlist plays as an ordinary playlist context, under its own id.
    const d = await api.playlist(tile.id);
    if (d.tracks.length === 0) {
      toast.show("Nothing to play in that playlist yet.");
      return;
    }
    await musicPlayer.playContext(
      { type: "playlist", id: d.id, name: d.name, tracks: d.tracks },
      null,
    );
  } catch {
    toast.show("Couldn't start that playlist.");
  }
}

export async function playAlbumFrom(albumId: string, trackId: string | null): Promise<void> {
  try {
    const album = await api.album(albumId);
    await musicPlayer.playContext(
      { type: "album", id: album.id, name: album.title, tracks: album.tracks },
      trackId,
    );
  } catch {
    toast.show("Couldn't start that album.");
  }
}
