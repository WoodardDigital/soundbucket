<script lang="ts">
import type { AlbumSummary } from "@soundbucket/api";
import { untrack } from "svelte";
import { api } from "../api/client";
import { session } from "../auth/session.svelte";
import { musicDownloads } from "../offline/music-downloads.svelte";
import AddToPlaylistSheet from "./AddToPlaylistSheet.svelte";
import AlbumCard from "./AlbumCard.svelte";
import InfiniteScroll from "./InfiniteScroll.svelte";
import { Paged } from "./paged.svelte";
import SelectButton from "./SelectButton.svelte";
import SelectionBar from "./SelectionBar.svelte";
import { Selection } from "./selection.svelte";
import { pickSort, readMusicView, writeMusicView } from "./view-state";

let { libraryId = null }: { libraryId?: string | null } = $props();

type SortKey = "added" | "title" | "artist" | "year";
const SORTS: { id: SortKey; label: string }[] = [
  { id: "added", label: "Recently added" },
  { id: "title", label: "Title" },
  { id: "artist", label: "Artist" },
  { id: "year", label: "Year" },
];

let sort = $state<SortKey>(
  pickSort(
    readMusicView().albumSort,
    SORTS.map((s) => s.id),
    "added",
  ),
);
$effect(() => writeMusicView({ albumSort: sort }));
const order = $derived(sort === "added" || sort === "year" ? "desc" : "asc");
const offline = $derived(session.offline);

const list = new Paged<AlbumSummary>(
  async (offset, signal) => {
    const r = await api.albums(
      { limit: 50, offset, sort, order, ...(libraryId ? { library: libraryId } : {}) },
      signal,
    );
    return { items: r.albums, total: r.total };
  },
  "albums",
  () => `albums|${session.userId}|${libraryId ?? ""}|${sort}`,
);

$effect(() => {
  void [sort, libraryId, offline];
  untrack(() => (offline ? list.stop() : list.reset()));
  return () => list.stop();
});

const local = $derived.by(() => {
  if (!offline) return [];
  const by: Record<SortKey, (a: AlbumSummary, b: AlbumSummary) => number> = {
    added: (a, b) => b.addedAt - a.addedAt,
    title: (a, b) => a.title.localeCompare(b.title),
    artist: (a, b) => a.albumArtist.name.localeCompare(b.albumArtist.name),
    year: (a, b) => (b.year ?? 0) - (a.year ?? 0),
  };
  return [...musicDownloads.downloadedAlbums()].sort(by[sort]);
});

const shown = $derived(offline ? local : list.items);
const empty = $derived(shown.length === 0 && !list.loading && !list.error);

// Multi-select: the API takes 100 albums per request.
const sel = new Selection(100);
const ids = $derived(shown.map((a) => a.id));
const picked = $derived(sel.pick(shown, (a) => a.id));
let bulkOpen = $state(false);

$effect(() => sel.retain(ids));
</script>

<h2 class="section-title head">Albums</h2>
<div class="sortrow">
  <label for="album-sort">Sort</label>
  <select id="album-sort" bind:value={sort}>
    {#each SORTS as s (s.id)}<option value={s.id}>{s.label}</option>{/each}
  </select>
  <span class="grow"></span>
  <SelectButton {sel} />
</div>

{#if empty}
  <p class="empty">
    {offline ? "No downloaded albums on this phone." : "No albums yet. Add a music library to get started."}
  </p>
{:else}
  <div class="grid" aria-label="Albums">
    {#each shown as a (a.id)}
      <AlbumCard album={a} {sel} order={ids} />
    {/each}
  </div>
{/if}
{#if !offline}<InfiniteScroll {list} />{/if}

<SelectionBar
  {sel}
  noun="album"
  {ids}
  disabled={offline}
  onadd={() => (bulkOpen = true)}
/>
<AddToPlaylistSheet
  bind:open={bulkOpen}
  target={{
    kind: "albums",
    albumIds: picked.map((a) => a.id),
    label: picked.length === 1 ? "1 album" : `${picked.length} albums`,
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
  .grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(150px, 1fr));
    gap: 20px 14px;
    padding: 16px 16px 0;
  }
  .grid :global(.card) {
    max-width: 220px;
  }
  .head {
    margin: 28px 16px 0;
  }
  @media (min-width: 700px) {
    .sortrow {
      justify-content: flex-end;
    }
    .grid {
      grid-template-columns: repeat(auto-fill, minmax(176px, 1fr));
      gap: 24px 18px;
    }
    .grid :global(.card) {
      max-width: none;
    }
  }
  .empty {
    margin: 40px 16px;
    text-align: center;
    font-size: 14px;
    color: var(--muted);
  }
</style>
