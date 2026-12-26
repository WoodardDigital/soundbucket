<script lang="ts">
import { coverColors } from "../format";

/** A request's cover: a same-origin `/api/requests/cover?u=` path, or the usual lettered placeholder. */
let { src, title }: { src: string | null; title: string } = $props();

let failed = $state(false);
const colors = $derived(coverColors(title));
const showImg = $derived(!!src && !failed);

$effect(() => {
  void src;
  failed = false;
});
</script>

<span class="cover" style="background: {colors.bg}; color: {colors.fg};">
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
    border-radius: var(--cover-radius, 6px);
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
    font-size: 14cqw;
    overflow: hidden;
    overflow-wrap: anywhere;
  }
</style>
