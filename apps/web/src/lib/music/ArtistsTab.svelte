<script lang="ts">
import type { ArtistSummary } from "@soundbucket/api";
import { untrack } from "svelte";
import { api } from "../api/client";
import { session } from "../auth/session.svelte";
import { albumCount, coverColors, songCount } from "../format";
import { musicDownloads } from "../offline/music-downloads.svelte";
import Cover from "../ui/Cover.svelte";
import Icon from "../ui/Icon.svelte";
import InfiniteScroll from "./InfiniteScroll.svelte";
import { Paged } from "./paged.svelte";

let { libraryId = null }: { libraryId?: string | null } = $props();

const offline = $derived(session.offline);

const list = new Paged<ArtistSummary>(
  async (offset, signal) => {
    const r = await api.artists(
      { limit: 50, offset, ...(libraryId ? { library: libraryId } : {}) },
      signal,
    );
    return { items: r.artists, total: r.total };
  },
  "artists",
  () => `artists|${session.userId}|${libraryId ?? ""}`,
);

$effect(() => {
  void [libraryId, offline];
  untrack(() => (offline ? list.stop() : list.reset()));
  return () => list.stop();
});

/** Offline: the album artists of downloaded albums only. */
const local = $derived.by<ArtistSummary[]>(() => {
  if (!offline) return [];
  const m = new Map<string, ArtistSummary>();
  for (const a of musicDownloads.downloadedAlbums()) {
    const have = m.get(a.albumArtist.id);
    if (have) {
      have.albumCount += 1;
      have.trackCount += a.trackCount;
      if (!have.coverHash && a.coverHash) {
        have.coverAlbumId = a.id;
        have.coverHash = a.coverHash;
      }
    } else {
      m.set(a.albumArtist.id, {
        id: a.albumArtist.id,
        libraryId: a.libraryId,
        name: a.albumArtist.name,
        albumCount: 1,
        trackCount: a.trackCount,
        coverAlbumId: a.coverHash ? a.id : null,
        coverHash: a.coverHash,
      });
    }
  }
  return [...m.values()].sort((x, y) => x.name.localeCompare(y.name));
});

const shown = $derived(offline ? local : list.items);
const empty = $derived(shown.length === 0 && !list.loading && !list.error);

function initial(name: string): string {
  return name.trim().charAt(0).toUpperCase() || "?";
}
</script>

{#if empty}
  <p class="empty">{offline ? "No downloaded artists on this phone." : "No artists yet."}</p>
{:else}
  <ul>
    {#each shown as a (a.id)}
      {@const c = coverColors(a.name)}
      <li>
        <a href={`/music/artists/${a.id}`} class="row">
          {#if a.coverAlbumId && a.coverHash}
            <span class="av art" data-testid="artist-art" aria-hidden="true">
              <Cover id={a.coverAlbumId} title={a.name} coverHash={a.coverHash} size="thumb" />
            </span>
          {:else}
            <span class="av" style="background: {c.bg}; color: {c.fg}" aria-hidden="true">{initial(a.name)}</span>
          {/if}
          <span class="txt">
            <span class="t">{a.name}</span>
            <span class="s">{albumCount(a.albumCount)} · {songCount(a.trackCount)}</span>
          </span>
          <Icon name="chevron" size={18} />
        </a>
      </li>
    {/each}
  </ul>
{/if}
{#if !offline}<InfiniteScroll {list} />{/if}

<style>
  ul {
    list-style: none;
    margin: 0;
    padding: 12px 0 0;
  }
  .row {
    display: flex;
    align-items: center;
    gap: 14px;
    padding: 8px 16px;
    min-height: 64px;
    color: var(--dim);
  }
  .av {
    width: 56px;
    height: 56px;
    flex: none;
    border-radius: 50%;
    display: flex;
    align-items: center;
    justify-content: center;
    font-family: var(--font-display);
    font-size: 24px;
    font-weight: 600;
  }
  .av.art {
    display: block;
    overflow: hidden;
  }
  .txt {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 3px;
  }
  .t {
    font-size: 14px;
    font-weight: 600;
    color: var(--text);
  }
  .s {
    font-size: 12px;
    color: var(--muted);
  }
  @media (min-width: 700px) {
    ul {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      column-gap: 24px;
    }
  }
  @media (min-width: 1100px) {
    ul {
      grid-template-columns: repeat(3, minmax(0, 1fr));
    }
  }
  .empty {
    margin: 40px 16px;
    text-align: center;
    font-size: 14px;
    color: var(--muted);
  }
</style>
