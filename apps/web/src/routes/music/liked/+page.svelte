<script lang="ts">
import type { PlaylistDetail, TrackSummary } from "@soundbucket/api";
import { untrack } from "svelte";
import { goto } from "$app/navigation";
import { api } from "$lib/api/client";
import { session } from "$lib/auth/session.svelte";
import { artistsLine, formatAlbumLength, formatTrackTime, songCount } from "$lib/format";
import PinToHome from "$lib/home/PinToHome.svelte";
import AddToPlaylistSheet from "$lib/music/AddToPlaylistSheet.svelte";
import DownloadButton from "$lib/music/detail/DownloadButton.svelte";
import DownloadNote from "$lib/music/detail/DownloadNote.svelte";
import HeartButton from "$lib/music/HeartButton.svelte";
import InfiniteScroll from "$lib/music/InfiniteScroll.svelte";
import { likeMenuItem } from "$lib/music/like-menu";
import { LIKED_ID, loadLikedDetail } from "$lib/music/liked-detail";
import PlaylistTile from "$lib/music/PlaylistTile.svelte";
import { Paged } from "$lib/music/paged.svelte";
import { playLiked } from "$lib/music/play";
import RowMenu from "$lib/music/RowMenu.svelte";
import { RADIO_OFFLINE_HINT, radioMenuItem, startRadio, trackSeed } from "$lib/music/radio-menu";
import { musicDownloads } from "$lib/offline/music-downloads.svelte";
import { player } from "$lib/player/engine.svelte";
import { musicPlayer } from "$lib/player/music-engine.svelte";
import { playlistShareMenuItems, shareMenuItems } from "$lib/shares/menu";
import { playlistShareTarget, trackShareTarget } from "$lib/shares/targets";
import Cover from "$lib/ui/Cover.svelte";
import Icon from "$lib/ui/Icon.svelte";

type SortKey = "liked" | "title" | "artist" | "album";
type Order = "asc" | "desc";
const SORTS: { id: SortKey; label: string }[] = [
  { id: "liked", label: "Recently liked" },
  { id: "title", label: "Title" },
  { id: "artist", label: "Artist" },
  { id: "album", label: "Album" },
];

let sort = $state<SortKey>("liked");
let order = $state<Order>("desc");
const offline = $derived(session.offline);

// Each sort starts in its natural direction; the order control can flip it afterwards.
function pickSort(e: Event): void {
  sort = (e.currentTarget as HTMLSelectElement).value as SortKey;
  order = sort === "liked" ? "desc" : "asc";
}

const list = new Paged<TrackSummary>(
  async (offset, signal) => {
    const r = await api.listLikes({ limit: 50, offset, sort, order }, signal);
    return { items: r.tracks, total: r.total };
  },
  "liked songs",
  () => `liked|${session.userId}|${sort}|${order}`,
);

$effect(() => {
  void [sort, order, offline];
  // Offline shows whatever this view had cached, with no network call.
  untrack(() => (offline ? void list.restore() : list.reset()));
  return () => list.stop();
});

// The whole list as a playlist-shaped snapshot: what the download button saves (online only).
let full = $state<PlaylistDetail | null>(null);
$effect(() => {
  void [offline, session.userId];
  if (offline) return;
  const ctl = new AbortController();
  void loadLikedDetail(ctl.signal)
    .then((d) => (full = d))
    .catch(() => undefined);
  return () => ctl.abort();
});

// Offline, a downloaded copy stands in for the list (and plays from the phone).
const snapshot = $derived(
  offline
    ? ((musicDownloads.recordOf("playlist", LIKED_ID)?.snapshot as PlaylistDetail) ?? null)
    : null,
);
const tracks = $derived(snapshot ? snapshot.tracks : list.items);
const detail = $derived(snapshot ?? full);
const status = $derived(musicDownloads.statusOf("playlist", LIKED_ID));
const showDownload = $derived(
  !!detail && (detail.tracks.some((t) => t.canDownload) || status !== "none"),
);
const here = $derived(musicPlayer.isCurrentContext("liked", "liked"));
const currentId = $derived(here ? (musicPlayer.current?.id ?? null) : null);
const empty = $derived(!offline && !list.loading && !list.error && list.total === 0);
const cachedOnly = $derived(offline && tracks.length === 0);
const length = $derived(tracks.reduce((s, t) => s + t.durationMs, 0));
const total = $derived(snapshot ? snapshot.tracks.length : list.total);

function available(t: TrackSummary): boolean {
  return !offline || musicDownloads.isTrackDownloaded(t.id);
}

/** The loaded rows are the whole list (or all there is offline): play those, else page the server. */
function loaded(): TrackSummary[] | undefined {
  if (snapshot) return snapshot.tracks.filter(available);
  return offline || list.done ? list.items : undefined;
}

async function playFrom(t: TrackSummary): Promise<void> {
  await playLiked({ startId: t.id, tracks: loaded(), sort, order });
}

async function start(shuffle: boolean): Promise<void> {
  if (tracks.length === 0) return;
  await playLiked({ shuffle, tracks: loaded(), sort, order });
  player.openFull();
}

async function playMain(): Promise<void> {
  if (here && musicPlayer.current && !musicPlayer.stopped) {
    if (!musicPlayer.playing) await musicPlayer.play();
    player.openFull();
    return;
  }
  await start(musicPlayer.shuffle);
}

let menuFor = $state<TrackSummary | null>(null);
let menuOpen = $state(false);
let addOpen = $state(false);
let addTrack = $state<TrackSummary | null>(null);

const items = $derived.by(() => {
  const t = menuFor;
  if (!t) return [];
  return [
    {
      label: "Add to playlist",
      icon: "playlist-add",
      disabled: offline,
      onselect: () => {
        addTrack = t;
        addOpen = true;
      },
    },
    likeMenuItem(t.id),
    radioMenuItem(trackSeed(t.id)),
    ...shareMenuItems(trackShareTarget(t)),
    {
      label: "Go to album",
      icon: "album",
      onselect: () => void goto(`/music/albums/${t.albumId}`),
    },
    {
      label: "Go to artist",
      icon: "music",
      onselect: () => void goto(`/music/artists/${t.albumArtist.id}`),
    },
  ];
});

let headerMenu = $state(false);
/** Liked Songs as a link: the longest song is only known once every song is loaded. */
const headerItems = $derived(
  playlistShareMenuItems(
    playlistShareTarget(
      { id: LIKED_ID, name: "Liked Songs", coverAlbumId: null, coverHash: null },
      snapshot || list.done ? tracks : [],
      total,
    ),
  ),
);

function back(): void {
  if (history.length > 1) history.back();
  else void goto("/music?tab=playlists");
}
</script>

<svelte:head><title>Liked Songs · SoundBucket</title></svelte:head>

<article>
  <div class="hero">
    <div class="bar">
      <button class="iconbtn" aria-label="Back" onclick={back}><Icon name="back" /></button>
      {#if headerItems.length > 0}
        <button class="iconbtn" aria-label="More options" onclick={() => (headerMenu = true)}>
          <Icon name="more" size={22} />
        </button>
      {/if}
    </div>
    <div class="art"><PlaylistTile name="Liked Songs" liked /></div>
  </div>

  <div class="body">
    <h1 class="title">Liked Songs</h1>
    <p class="meta">
      {#if total > 0}
        {songCount(total)}{snapshot || list.done ? ` · ${formatAlbumLength(length)}` : ""}
      {/if}
    </p>

    <div class="actions">
      <button class="btn-secondary" disabled={tracks.length === 0} onclick={() => start(true)}>
        <Icon name="shuffle" size={20} /> Shuffle
      </button>
      <button
        class="btn-secondary"
        disabled={offline || total === 0}
        title={offline ? RADIO_OFFLINE_HINT : undefined}
        onclick={() => void startRadio({ type: "liked" })}
      >
        <Icon name="radio" size={20} /> Start radio
      </button>
      {#if showDownload && detail}
        <DownloadButton kind="playlist" {detail} noun="playlist" />
      {/if}
      <PinToHome pin={{ type: "liked" }} />
      <span class="grow"></span>
      <button class="play" aria-label="Play Liked Songs" disabled={tracks.length === 0} onclick={playMain}>
        <Icon name="play" size={26} />
      </button>
    </div>

    {#if showDownload}
      <DownloadNote
        kind="playlist"
        id={LIKED_ID}
        idle="Streams from the server · tap the download icon to keep it offline"
        fresh={offline ? null : full}
      />
    {/if}

    <div class="sortrow">
      <label for="liked-sort">Sort</label>
      <select id="liked-sort" value={sort} onchange={pickSort}>
        {#each SORTS as s (s.id)}<option value={s.id}>{s.label}</option>{/each}
      </select>
      <label for="liked-order">Order</label>
      <select id="liked-order" bind:value={order}>
        <option value="asc">Ascending</option>
        <option value="desc">Descending</option>
      </select>
    </div>
  </div>

  <div class="list">
    {#if cachedOnly}
      <div class="none">
        <h2 class="section-title">You're offline</h2>
        <p>Liked Songs isn't available without a connection yet.</p>
      </div>
    {:else if empty}
      <p class="none">Tap the heart on any song to save it here.</p>
    {:else if tracks.length > 0}
      <ul class="tracks">
        {#each tracks as t (t.id)}
          {@const cur = currentId === t.id}
          <li class="row">
            <button class="play-row" class:cur aria-current={cur ? "true" : undefined} onclick={() => playFrom(t)}>
              <span class="thumb"><Cover id={t.albumId} title={t.albumTitle} coverHash={t.coverHash} /></span>
              <span class="txt">
                <span class="name">{t.title}{cur ? " · playing" : ""}</span>
                <span class="sub">{artistsLine(t.artists)} · {t.albumTitle}</span>
              </span>
              <span class="len">{formatTrackTime(t.durationMs)}</span>
            </button>
            <HeartButton trackId={t.id} />
            <button class="more" aria-label={`More for ${t.title}`} onclick={() => { menuFor = t; menuOpen = true; }}>
              <Icon name="more" size={20} />
            </button>
          </li>
        {/each}
      </ul>
    {/if}
    {#if !offline}<InfiniteScroll {list} />{/if}
  </div>
</article>

<RowMenu bind:open={headerMenu} title="Liked Songs" items={headerItems} />
<RowMenu bind:open={menuOpen} title={menuFor?.title ?? "More"} {items} />
<AddToPlaylistSheet
  bind:open={addOpen}
  target={addTrack ? { kind: "track", track: addTrack } : null}
/>

<style>
  .iconbtn {
    width: 48px;
    height: 48px;
    display: flex;
    align-items: center;
    justify-content: center;
    color: var(--text);
    border-radius: 50%;
  }
  .hero {
    padding: 8px;
    display: flex;
    flex-direction: column;
    align-items: center;
  }
  .bar {
    align-self: stretch;
    display: flex;
    justify-content: space-between;
    min-height: 48px;
  }
  .art {
    width: 200px;
    max-width: 65%;
    margin-top: 4px;
    box-shadow: 0 16px 40px rgba(0, 0, 0, 0.45);
    border-radius: 6px;
  }
  .body {
    padding: 12px 16px 0;
  }
  .title {
    font-family: var(--font-display);
    font-size: 24px;
    font-weight: 700;
    letter-spacing: -0.01em;
  }
  .meta {
    margin-top: 4px;
    min-height: 1.2em;
    font-size: 13px;
    color: var(--muted);
  }
  .actions {
    display: flex;
    align-items: center;
    gap: 8px;
    margin-top: 14px;
  }
  .grow {
    flex: 1;
  }
  .play {
    width: 56px;
    height: 56px;
    border-radius: 50%;
    background: var(--accent);
    color: var(--on-accent);
    display: flex;
    align-items: center;
    justify-content: center;
    padding-left: 3px;
  }
  .play:disabled {
    opacity: 0.45;
  }
  .sortrow {
    display: flex;
    align-items: center;
    gap: 8px;
    margin-top: 12px;
    font-size: 12px;
    color: var(--muted);
  }
  select {
    height: 48px;
    padding: 0 12px;
    border-radius: 8px;
    background: var(--chip);
    color: var(--text);
    border: 0;
    font-size: 13px;
    font-weight: 600;
  }
  .none {
    margin: 24px 16px;
    font-size: 14px;
    color: var(--muted);
  }
  .tracks {
    list-style: none;
    margin: 12px 0 0;
    padding: 0 0 24px;
  }
  .row {
    display: flex;
    align-items: center;
    min-height: 60px;
    padding-right: 4px;
  }
  .play-row {
    flex: 1;
    min-width: 0;
    display: flex;
    align-items: center;
    gap: 12px;
    padding: 6px 0 6px 16px;
    min-height: 60px;
    text-align: left;
    color: var(--text);
  }
  .play-row.cur {
    color: var(--accent-text);
  }
  .thumb {
    width: 48px;
    flex: none;
  }
  .txt {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 3px;
  }
  .name,
  .sub {
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .name {
    font-size: 14px;
    font-weight: 600;
  }
  .sub {
    font-size: 12px;
    color: var(--muted);
  }
  .len {
    font-size: 12px;
    color: var(--muted);
    font-variant-numeric: tabular-nums;
  }
  .more {
    width: 44px;
    height: 48px;
    flex: none;
    display: flex;
    align-items: center;
    justify-content: center;
    color: var(--muted);
  }

  @media (min-width: 700px) {
    .art {
      width: 240px;
    }
  }
  @media (min-width: 1100px) {
    article {
      display: grid;
      grid-template-columns: 320px minmax(0, 1fr);
      grid-template-rows: auto auto 1fr;
      column-gap: 32px;
      align-items: start;
    }
    .hero {
      grid-column: 1;
      grid-row: 1;
    }
    .body {
      grid-column: 1;
      grid-row: 2;
    }
    .list {
      grid-column: 2;
      grid-row: 1 / span 3;
    }
    .art {
      width: 100%;
      max-width: 304px;
    }
  }
</style>
