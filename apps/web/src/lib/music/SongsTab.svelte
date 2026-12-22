<script lang="ts">
import type { TrackSummary } from "@soundbucket/api";
import { untrack } from "svelte";
import { goto } from "$app/navigation";
import { api } from "../api/client";
import { session } from "../auth/session.svelte";
import { artistsLine, formatTrackTime, songCount } from "../format";
import { musicDownloads } from "../offline/music-downloads.svelte";
import { shareMenuItems } from "../shares/menu";
import { trackShareTarget } from "../shares/targets";
import Cover from "../ui/Cover.svelte";
import Icon from "../ui/Icon.svelte";
import { toast } from "../ui/toast.svelte";
import AddToPlaylistSheet from "./AddToPlaylistSheet.svelte";
import HeartButton from "./HeartButton.svelte";
import InfiniteScroll from "./InfiniteScroll.svelte";
import { likeMenuItem } from "./like-menu";
import { longpress } from "./longpress";
import { Paged } from "./paged.svelte";
import { playAlbumFrom, playTracks } from "./play";
import RowMenu from "./RowMenu.svelte";
import { radioMenuItem, trackSeed } from "./radio-menu";
import SelectButton from "./SelectButton.svelte";
import SelectionBar from "./SelectionBar.svelte";
import SelectMark from "./SelectMark.svelte";
import { Selection } from "./selection.svelte";
import { pickSort, readMusicView, writeMusicView } from "./view-state";

let { libraryId = null }: { libraryId?: string | null } = $props();

type SortKey = "title" | "artist" | "album" | "added";
const SORTS: { id: SortKey; label: string }[] = [
  { id: "title", label: "Title" },
  { id: "artist", label: "Artist" },
  { id: "album", label: "Album" },
  { id: "added", label: "Recently added" },
];

let sort = $state<SortKey>(
  pickSort(
    readMusicView().songSort,
    SORTS.map((s) => s.id),
    "title",
  ),
);
// Remembered for the tab, so coming back from an album keeps the order.
$effect(() => writeMusicView({ songSort: sort }));
const order = $derived(sort === "added" ? "desc" : "asc");
const offline = $derived(session.offline);

const list = new Paged<TrackSummary>(
  async (offset, signal) => {
    const r = await api.tracks(
      { limit: 50, offset, sort, order, ...(libraryId ? { library: libraryId } : {}) },
      signal,
    );
    return { items: r.tracks, total: r.total };
  },
  "songs",
  () => `songs|${session.userId}|${libraryId ?? ""}|${sort}`,
);

$effect(() => {
  void [sort, libraryId, offline];
  untrack(() => (offline ? list.stop() : list.reset()));
  return () => list.stop();
});

const local = $derived.by(() => {
  if (!offline) return [];
  const key: Record<SortKey, (t: TrackSummary) => string> = {
    title: (t) => t.title,
    artist: (t) => artistsLine(t.artists),
    album: (t) => t.albumTitle,
    added: (t) => t.albumTitle,
  };
  return [...musicDownloads.downloadedTracks()].sort((a, b) =>
    key[sort](a).localeCompare(key[sort](b)),
  );
});

const shown = $derived(offline ? local : list.items);
const empty = $derived(shown.length === 0 && !list.loading && !list.error);

// Multi-select: the API takes 500 songs per request.
const sel = new Selection(500);
const ids = $derived(shown.map((t) => t.id));
const picked = $derived(sel.pick(shown, (t) => t.id));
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

function openMenu(t: TrackSummary) {
  menuFor = t;
  menuOpen = true;
}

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
</script>

<div class="sortrow">
  <label for="song-sort">Sort</label>
  <select id="song-sort" bind:value={sort}>
    {#each SORTS as s (s.id)}<option value={s.id}>{s.label}</option>{/each}
  </select>
  <span class="grow"></span>
  <SelectButton {sel} />
</div>

{#if empty}
  <p class="empty">{offline ? "No downloaded songs on this phone." : "No songs yet."}</p>
{:else}
  <ul>
    {#each shown as t (t.id)}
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
          <button class="more" aria-label={`More for ${t.title}`} onclick={() => openMenu(t)}>
            <Icon name="more" size={20} />
          </button>
        {/if}
      </li>
    {/each}
  </ul>
{/if}
{#if !offline}<InfiniteScroll {list} />{/if}

<SelectionBar
  {sel}
  noun="song"
  {ids}
  disabled={offline}
  onadd={() => (bulkOpen = true)}
  onplay={() => void playTracks(picked)}
  likeIds={picked.map((t) => t.id)}
/>

<RowMenu bind:open={menuOpen} title={menuFor?.title ?? "More"} {items} />
<AddToPlaylistSheet
  bind:open={addOpen}
  target={addTrack ? { kind: "track", track: addTrack } : null}
/>
<AddToPlaylistSheet
  bind:open={bulkOpen}
  target={{
    kind: "tracks",
    trackIds: picked.map((t) => t.id),
    label: songCount(picked.length),
  }}
  onadded={() => sel.exit()}
/>

<style>
  .sortrow {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 10px 16px 0;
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
  .grow {
    flex: 1;
  }
  .row.picked {
    background: var(--surface);
  }
  ul {
    list-style: none;
    margin: 0;
    padding: 8px 0 0;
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
    .sortrow {
      justify-content: flex-end;
    }
  }
  @media (min-width: 1100px) {
    ul {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      column-gap: 24px;
    }
  }
  .empty {
    margin: 40px 16px;
    text-align: center;
    font-size: 14px;
    color: var(--muted);
  }
</style>
