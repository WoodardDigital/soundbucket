<script lang="ts">
import type { AlbumSummary, GenreSummary, TrackSummary } from "@soundbucket/api";
import { untrack } from "svelte";
import { goto } from "$app/navigation";
import { page } from "$app/state";
import { ApiError, api } from "$lib/api/client";
import { session } from "$lib/auth/session.svelte";
import { albumCount, artistsLine, coverColors, formatTrackTime, songCount } from "$lib/format";
import PinToHome from "$lib/home/PinToHome.svelte";
import AddToPlaylistSheet from "$lib/music/AddToPlaylistSheet.svelte";
import AlbumCard from "$lib/music/AlbumCard.svelte";
import HeartButton from "$lib/music/HeartButton.svelte";
import InfiniteScroll from "$lib/music/InfiniteScroll.svelte";
import { likeMenuItem } from "$lib/music/like-menu";
import { longpress } from "$lib/music/longpress";
import { Paged } from "$lib/music/paged.svelte";
import { playAlbumFrom, playGenre, playTracks } from "$lib/music/play";
import RowMenu from "$lib/music/RowMenu.svelte";
import { RADIO_OFFLINE_HINT, radioMenuItem, startRadio, trackSeed } from "$lib/music/radio-menu";
import SelectButton from "$lib/music/SelectButton.svelte";
import SelectionBar from "$lib/music/SelectionBar.svelte";
import SelectMark from "$lib/music/SelectMark.svelte";
import { Selection } from "$lib/music/selection.svelte";
import { shareMenuItems } from "$lib/shares/menu";
import { trackShareTarget } from "$lib/shares/targets";
import Cover from "$lib/ui/Cover.svelte";
import Icon from "$lib/ui/Icon.svelte";
import { toast } from "$lib/ui/toast.svelte";

const id = $derived(page.params.id ?? "");
const offline = $derived(session.offline);

let genre = $state<GenreSummary | null>(null);
let albums = $state<AlbumSummary[]>([]);
let failure = $state<"notfound" | null>(null);
let starting = $state(false);

// The first page also carries the genre and its albums; later pages only add songs.
const songs = new Paged<TrackSummary>(async (offset, signal) => {
  try {
    const r = await api.genre(id, { limit: 50, offset }, signal);
    if (offset === 0) {
      genre = r.genre;
      albums = r.albums;
    }
    return { items: r.tracks, total: r.total };
  } catch (err) {
    if (offset === 0 && err instanceof ApiError && err.status === 404) {
      failure = "notfound";
      return { items: [], total: 0 };
    }
    throw err;
  }
}, "songs");

$effect(() => {
  void id;
  if (offline) return;
  untrack(() => {
    genre = null;
    albums = [];
    failure = null;
    songs.reset();
  });
  return () => songs.stop();
});

const colors = $derived(coverColors(genre?.name ?? ""));

async function start(shuffle: boolean): Promise<void> {
  if (!genre || starting) return;
  starting = true;
  try {
    await playGenre(genre.id, genre.name, { shuffle });
  } finally {
    starting = false;
  }
}

// Add all: the whole genre (up to 500 songs, the API's cap) into a playlist.
let allIds = $state<string[]>([]);
let allOpen = $state(false);
let fetchingAll = $state(false);
async function addAll(): Promise<void> {
  if (!genre || fetchingAll) return;
  fetchingAll = true;
  try {
    const r = await api.genreTrackIds(genre.id);
    if (r.trackIds.length === 0) return void toast.show("No songs in this genre.");
    if (r.total > r.trackIds.length) toast.show(`Adding the first ${r.trackIds.length} songs`);
    allIds = r.trackIds;
    allOpen = true;
  } catch {
    toast.show("Couldn't load this genre's songs.");
  } finally {
    fetchingAll = false;
  }
}

// Multi-select on the loaded songs, as on the Songs tab.
const sel = new Selection(500);
const ids = $derived(songs.items.map((t) => t.id));
const picked = $derived(sel.pick(songs.items, (t) => t.id));
let bulkOpen = $state(false);
$effect(() => sel.retain(ids));
function tap(t: TrackSummary, e: MouseEvent) {
  if (!sel.active) return void playAlbumFrom(t.albumId, t.id);
  if (!sel.click(ids, t.id, e.shiftKey)) toast.show(`${sel.max} songs is the most at once`);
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

function back(): void {
  if (history.length > 1) history.back();
  else void goto("/music?tab=genres");
}
</script>

<svelte:head><title>{genre ? `${genre.name} · SoundBucket` : "Genre · SoundBucket"}</title></svelte:head>

{#if offline}
  <div class="state">
    <button class="backbtn" aria-label="Back" onclick={back}><Icon name="back" /></button>
    <h1 class="section-title">You're offline</h1>
    <p>Genres need a connection.</p>
  </div>
{:else if !genre}
  {#if failure || songs.error}
    <div class="state">
      <button class="backbtn" aria-label="Back" onclick={back}><Icon name="back" /></button>
      {#if failure === "notfound"}
        <h1 class="section-title">Genre not found</h1>
      {:else}
        <h1 class="section-title">Couldn't load this genre</h1>
        <button class="btn-secondary" onclick={() => songs.reset()}>Try again</button>
      {/if}
      <button class="btn-secondary" onclick={back}>Go back</button>
    </div>
  {:else}
    <p class="state" aria-busy="true">Loading…</p>
  {/if}
{:else}
  <article>
    <div class="hero" style="background: linear-gradient(color-mix(in srgb, {colors.bg} 55%, var(--bg)), var(--bg))">
      <button class="backbtn" aria-label="Back" onclick={back}><Icon name="back" /></button>
      <h1 class="title">{genre.name}</h1>
      <p class="meta">{albumCount(genre.albumCount)} · {songCount(genre.trackCount)}</p>
      <div class="actions">
        <button class="btn-secondary" disabled={starting} onclick={() => start(true)}>
          <Icon name="shuffle" size={20} /> Shuffle
        </button>
        <button class="btn-primary" disabled={starting} onclick={() => start(false)}>
          <Icon name="play" size={20} /> Play all
        </button>
        <button class="btn-secondary" disabled={fetchingAll} onclick={addAll}>
          <Icon name="playlist-add" size={20} /> Add all to playlist
        </button>
        <button
          class="btn-secondary"
          disabled={offline}
          title={offline ? RADIO_OFFLINE_HINT : undefined}
          onclick={() => genre && void startRadio({ type: "genre", id: genre.id })}
        >
          <Icon name="radio" size={20} /> Start radio
        </button>
        <PinToHome pin={{ type: "genre", id: genre.id }} />
      </div>
    </div>

    {#if albums.length > 0}
      <section aria-labelledby="albums-h">
        <h2 id="albums-h" class="section-title">Albums</h2>
        <ul class="grid">
          {#each albums as a (a.id)}
            <li><AlbumCard album={a} /></li>
          {/each}
        </ul>
      </section>
    {/if}

    <section aria-labelledby="songs-h">
      <div class="songs-head">
        <h2 id="songs-h" class="section-title">Songs</h2>
        <SelectButton {sel} />
      </div>
      <ul class="songs">
        {#each songs.items as t (t.id)}
          {@const on = sel.has(t.id)}
          <li
            class="row"
            class:picked={sel.active && on}
            use:longpress={() => !sel.active && sel.enter(t.id)}
          >
            <button class="play" aria-pressed={sel.active ? on : undefined} onclick={(e) => tap(t, e)}>
              {#if sel.active}<SelectMark {on} />{/if}
              <span class="thumb"><Cover id={t.albumId} title={t.albumTitle} coverHash={t.coverHash} /></span>
              <span class="txt">
                <span class="t">{t.title}</span>
                <span class="s">{artistsLine(t.artists)} · {t.albumTitle}</span>
              </span>
              <span class="d">{formatTrackTime(t.durationMs)}</span>
            </button>
            {#if sel.active}
              <span class="more" aria-hidden="true"></span>
            {:else}
              <HeartButton trackId={t.id} />
              <button class="more" aria-label={`More for ${t.title}`} onclick={() => { menuFor = t; menuOpen = true; }}>
                <Icon name="more" size={20} />
              </button>
            {/if}
          </li>
        {/each}
      </ul>
      <InfiniteScroll list={songs} />
    </section>
  </article>

  <SelectionBar
    {sel}
    noun="song"
    {ids}
    onadd={() => (bulkOpen = true)}
    onplay={() => void playTracks(picked)}
    likeIds={picked.map((t) => t.id)}
  />
  <AddToPlaylistSheet
    bind:open={bulkOpen}
    target={{ kind: "tracks", trackIds: picked.map((t) => t.id), label: songCount(picked.length) }}
    onadded={() => sel.exit()}
  />
  <AddToPlaylistSheet
    bind:open={allOpen}
    target={allIds.length > 0
      ? { kind: "tracks", trackIds: allIds, label: `${genre.name} · ${songCount(allIds.length)}` }
      : null}
  />
  <RowMenu bind:open={menuOpen} title={menuFor?.title ?? "More"} {items} />
  <AddToPlaylistSheet
    bind:open={addOpen}
    target={addTrack ? { kind: "track", track: addTrack } : null}
  />
{/if}

<style>
  .row.picked {
    background: var(--surface);
  }
  .songs-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  .state {
    padding: 24px 16px;
    display: flex;
    flex-direction: column;
    gap: 12px;
    align-items: flex-start;
    color: var(--muted);
  }
  .backbtn {
    align-self: flex-start;
    width: 48px;
    height: 48px;
    display: flex;
    align-items: center;
    justify-content: center;
    border-radius: 50%;
    color: var(--text);
  }
  .hero {
    padding: 8px 16px 20px;
    display: flex;
    flex-direction: column;
    align-items: center;
  }
  .hero .backbtn {
    align-self: flex-start;
    margin-left: -8px;
  }
  .title {
    margin-top: 6px;
    font-family: var(--font-display);
    font-size: 24px;
    font-weight: 700;
    text-align: center;
    overflow-wrap: anywhere;
  }
  .meta {
    margin-top: 4px;
    font-size: 13px;
    color: var(--muted);
  }
  .actions {
    margin-top: 16px;
    display: flex;
    flex-wrap: wrap;
    justify-content: center;
    gap: 10px;
  }
  .actions :global(button) {
    min-height: 48px;
    display: inline-flex;
    align-items: center;
    gap: 8px;
  }
  section {
    padding: 8px 16px 16px;
  }
  .grid {
    list-style: none;
    margin: 12px 0 0;
    padding: 0;
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 16px 12px;
  }
  .songs {
    list-style: none;
    margin: 8px -16px 0;
    padding: 0;
  }
  .row {
    display: flex;
    align-items: center;
    min-height: 60px;
  }
  .play {
    flex: 1;
    min-width: 0;
    display: flex;
    align-items: center;
    gap: 12px;
    padding: 6px 0 6px 16px;
    min-height: 60px;
    text-align: left;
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
  .t,
  .s {
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .t {
    font-size: 14px;
    font-weight: 600;
  }
  .s {
    font-size: 12px;
    color: var(--muted);
  }
  .d {
    font-size: 12px;
    color: var(--muted);
    font-variant-numeric: tabular-nums;
  }
  .more {
    width: 48px;
    height: 48px;
    flex: none;
    display: flex;
    align-items: center;
    justify-content: center;
    color: var(--muted);
  }
  @media (min-width: 700px) {
    .grid {
      grid-template-columns: repeat(auto-fill, minmax(176px, 1fr));
    }
  }
  @media (min-width: 1100px) {
    .songs {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      column-gap: 24px;
    }
  }
</style>
