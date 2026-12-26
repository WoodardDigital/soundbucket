<script lang="ts">
import { coverUrl } from "../api/client";
import { coverColors } from "../format";

let {
  id,
  title,
  coverHash,
  size = "thumb",
  radius = 6,
  fontSize,
}: {
  id: string;
  title: string;
  coverHash: string | null;
  size?: "thumb" | "full";
  radius?: number;
  /** Placeholder lettering size in px; default scales with the box. */
  fontSize?: number;
} = $props();

let failed = $state(false);
const src = $derived(coverUrl(id, coverHash, size));
const colors = $derived(coverColors(title));
const showImg = $derived(!!src && !failed);

$effect(() => {
  void src;
  failed = false;
});
</script>

<span
  class="cover"
  style="border-radius: var(--cover-radius, {radius}px); background: {colors.bg}; color: {colors.fg};{fontSize
    ? ` font-size: ${fontSize}px;`
    : ''}"
>
  {#if showImg}
    <img {src} alt="" loading="lazy" decoding="async" onerror={() => (failed = true)} />
  {:else}
    <span class="ph" aria-hidden="true">{title}</span>
  {/if}
</span>

<style>
  .cover {
    position: relative;
    display: block;
    width: 100%;
    aspect-ratio: 1 / 1;
    overflow: hidden;
    flex: none;
    container-type: inline-size;
  }
  img {
    width: 100%;
    height: 100%;
    object-fit: cover;
    display: block;
  }
  .ph {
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
