<script lang="ts">
import type { AlbumSummary, PlaylistSummary, TrackSummary } from "@soundbucket/api";
import { ApiError, api } from "../api/client";
import Cover from "../ui/Cover.svelte";
import Sheet from "../ui/Sheet.svelte";
import { toast } from "../ui/toast.svelte";

/** One pickable album: just what the grid needs. */
interface Pick {
  id: string;
  title: string;
  coverHash: string;
}

let {
  open = $bindable(false),
  playlistId,
  coverAlbumId = null,
  tracks,
  onchosen,
}: {
  open?: boolean;
  playlistId: string;
  /** The current cover, if one is set (shows "Use the default"). */
  coverAlbumId?: string | null;
  /** The playlist's tracks, in order: their albums are offered first. */
  tracks: TrackSummary[];
  /** The server accepted the change; the page updates its header. */
  onchosen: (p: PlaylistSummary) => void;
} = $props();

const SEARCH_LIMIT = 24;

/** Distinct albums of the playlist, in playlist order, that have art. */
const fromPlaylist = $derived.by(() => {
  const seen = new Set<string>();
  const out: Pick[] = [];
  for (const t of tracks) {
    if (!t.coverHash || seen.has(t.albumId)) continue;
    seen.add(t.albumId);
    out.push({ id: t.albumId, title: t.albumTitle, coverHash: t.coverHash });
  }
  return out;
});

let text = $state("");
let results = $state<Pick[]>([]);
let searching = $state(false);
let searchError = $state(false);
let busy = $state(false);
let timer: ReturnType<typeof setTimeout> | undefined;
let controller: AbortController | undefined;

const query = $derived(text.trim());

function withArt(albums: AlbumSummary[]): Pick[] {
  return albums.flatMap((a) =>
    a.coverHash ? [{ id: a.id, title: a.title, coverHash: a.coverHash }] : [],
  );
}

$effect(() => {
  const q = query;
  clearTimeout(timer);
  controller?.abort();
  if (!open || q.length === 0) {
    results = [];
    searching = false;
    searchError = false;
    return;
  }
  searching = true;
  searchError = false;
  const mine = new AbortController();
  controller = mine;
  timer = setTimeout(async () => {
    try {
      const r = await api.albums({ q, limit: SEARCH_LIMIT, sort: "title" }, mine.signal);
      if (mine.signal.aborted) return;
      results = withArt(r.albums);
    } catch {
      if (mine.signal.aborted) return;
      results = [];
      searchError = true;
    } finally {
      if (!mine.signal.aborted) searching = false;
    }
  }, 250);
  return () => {
    clearTimeout(timer);
    mine.abort();
  };
});

$effect(() => {
  if (open) text = "";
});

async function save(albumId: string | null) {
  if (busy) return;
  busy = true;
  try {
    const p = await api.setPlaylistCover(playlistId, albumId);
    open = false;
    onchosen(p);
    toast.show(albumId ? "Cover updated" : "Cover reset");
  } catch (err) {
    toast.show(
      err instanceof ApiError && err.isNetwork
        ? "You're offline"
        : err instanceof ApiError && err.code === "invalid_cover"
          ? "That album isn't available."
          : "Couldn't change the cover. Try again.",
    );
  } finally {
    busy = false;
  }
}
</script>

{#snippet grid(items: Pick[], label: string)}
  <ul class="grid" aria-label={label}>
    {#each items as a (a.id)}
      <li>
        <button
          type="button"
          class="pick"
          class:current={a.id === coverAlbumId}
          aria-label={a.title}
          aria-pressed={a.id === coverAlbumId}
          disabled={busy}
          onclick={() => save(a.id)}
        >
          <Cover id={a.id} title={a.title} coverHash={a.coverHash} size="thumb" />
          <span class="cap" aria-hidden="true">{a.title}</span>
        </button>
      </li>
    {/each}
  </ul>
{/snippet}

<Sheet {open} title="Choose a cover" onclose={() => (open = false)}>
  {#if coverAlbumId}
    <button type="button" class="btn-secondary reset" disabled={busy} onclick={() => save(null)}>
      Use the default
    </button>
  {/if}

  {#if fromPlaylist.length > 0}
    <h3 class="h">From this playlist</h3>
    {@render grid(fromPlaylist, "From this playlist")}
  {/if}

  <h3 class="h">Search albums</h3>
  <input
    class="input"
    type="search"
    placeholder="Search albums"
    aria-label="Search albums"
    autocomplete="off"
    maxlength="200"
    bind:value={text}
  />
  {#if query && results.length > 0}
    {@render grid(results, "Matching albums")}
  {:else if query && searching}
    <p class="note" aria-busy="true">Searching…</p>
  {:else if query && searchError}
    <p class="note" role="alert">Couldn't search albums.</p>
  {:else if query}
    <p class="note">No albums with a cover match.</p>
  {/if}
</Sheet>

<style>
  .h {
    margin: 16px 0 8px;
    font-size: 13px;
    font-weight: 600;
    color: var(--muted);
  }
  .reset {
    width: 100%;
  }
  .grid {
    list-style: none;
    margin: 0;
    padding: 0;
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(88px, 1fr));
    gap: 10px;
  }
  .pick {
    display: block;
    width: 100%;
    border-radius: 6px;
  }
  .cap {
    display: block;
    margin-top: 6px;
    font-size: 13px;
    color: var(--muted);
    text-align: left;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .pick.current {
    outline: 3px solid var(--accent);
    outline-offset: 2px;
  }
  .note {
    margin: 12px 0;
    font-size: 14px;
    color: var(--muted);
  }
</style>
