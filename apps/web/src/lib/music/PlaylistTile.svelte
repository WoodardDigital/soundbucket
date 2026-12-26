<script lang="ts">
import { coverColors } from "../format";
import Cover from "../ui/Cover.svelte";
import Icon from "../ui/Icon.svelte";

/**
 * `liked` is the Liked Songs tile: an accent gradient with a heart instead of the name. With both
 * `coverAlbumId` and `coverHash` the tile shows that album's art instead of the coloured name.
 */
let {
  name,
  size,
  liked = false,
  coverAlbumId = null,
  coverHash = null,
}: {
  name: string;
  size?: number;
  liked?: boolean;
  coverAlbumId?: string | null;
  coverHash?: string | null;
} = $props();
const colors = $derived(coverColors(name));
</script>

{#if liked}
  <span class="tile heart" style={size ? `width: ${size}px;` : undefined} aria-hidden="true">
    <Icon name="heart-filled" size={48} />
  </span>
{:else if coverAlbumId && coverHash}
  <span class="tile art" style={size ? `width: ${size}px;` : undefined} aria-hidden="true">
    <Cover id={coverAlbumId} title={name} {coverHash} size="thumb" />
  </span>
{:else}
  <span
    class="tile"
    style="background: {colors.bg}; color: {colors.fg};{size ? ` width: ${size}px;` : ''}"
    aria-hidden="true"
  >
    <span class="t">{name}</span>
  </span>
{/if}

<style>
  .tile {
    position: relative;
    display: block;
    width: 100%;
    aspect-ratio: 1 / 1;
    border-radius: 6px;
    overflow: hidden;
    flex: none;
    container-type: inline-size;
  }
  .tile.heart {
    display: flex;
    align-items: center;
    justify-content: center;
    background: linear-gradient(135deg, var(--accent), color-mix(in srgb, var(--accent) 35%, var(--bg)));
    color: var(--on-accent);
  }
  .t {
    position: absolute;
    inset: 0;
    display: flex;
    align-items: flex-end;
    padding: 8%;
    font-family: var(--font-display);
    font-weight: 600;
    line-height: 1.1;
    font-size: 12cqw;
    overflow: hidden;
    overflow-wrap: anywhere;
  }
</style>
