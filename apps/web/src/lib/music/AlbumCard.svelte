<script lang="ts">
import type { AlbumSummary } from "@soundbucket/api";
import CardPlay from "../ui/CardPlay.svelte";
import Cover from "../ui/Cover.svelte";
import { toast } from "../ui/toast.svelte";
import { longpress } from "./longpress";
import SelectMark from "./SelectMark.svelte";
import type { Selection } from "./selection.svelte";

/**
 * With `sel`, the card joins that grid's multi-select: a long-press starts selecting, and while
 * selecting a tap (or space) toggles it instead of opening the album. `order` is the grid's ids in
 * display order, for shift-click ranges.
 */
let {
  album,
  sel,
  order = [],
}: { album: AlbumSummary; sel?: Selection; order?: string[] } = $props();

const selecting = $derived(!!sel?.active);
const picked = $derived(!!sel?.has(album.id));

function toggle(e: MouseEvent) {
  if (sel && !sel.click(order, album.id, e.shiftKey)) {
    toast.show(`${sel.max} albums is the most at once`);
  }
}
</script>

{#snippet face()}
  <span class="art">
    <Cover id={album.id} title={album.title} coverHash={album.coverHash} size="thumb" />
    {#if selecting}
      <span class="mark"><SelectMark on={picked} /></span>
    {:else}
      <CardPlay />
    {/if}
  </span>
  <span class="t tile-text">{album.title}</span>
  <span class="a tile-text">{album.albumArtist.name}</span>
{/snippet}

{#if selecting}
  <button
    type="button"
    class="card tile-card pick"
    class:picked
    aria-pressed={picked}
    aria-label={`${album.title}, ${album.albumArtist.name}`}
    onclick={toggle}
  >
    {@render face()}
  </button>
{:else if sel}
  <a
    class="card tile-card"
    href={`/music/albums/${album.id}`}
    use:longpress={() => sel.enter(album.id)}
  >
    {@render face()}
  </a>
{:else}
  <a class="card tile-card" href={`/music/albums/${album.id}`}>{@render face()}</a>
{/if}

<style>
  .card {
    display: flex;
    flex-direction: column;
    gap: 8px;
    min-width: 0;
    -webkit-touch-callout: none;
  }
  .pick {
    text-align: left;
    color: inherit;
  }
  .pick.picked .art {
    outline: 3px solid var(--accent);
    outline-offset: -3px;
    border-radius: 6px;
  }
  .art {
    position: relative;
    display: block;
  }
  .mark {
    position: absolute;
    top: 8px;
    left: 8px;
    display: flex;
    background: rgba(0, 0, 0, 0.35);
    border-radius: 50%;
  }
  .t {
    font-size: 13px;
    font-weight: 600;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .a {
    font-size: 12px;
    color: var(--muted);
    margin-top: -4px;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
</style>
