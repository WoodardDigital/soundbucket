<script lang="ts">
import Icon from "../ui/Icon.svelte";
import type { Paged } from "./paged.svelte";

let { list }: { list: Paged<unknown> } = $props();
let sentinel = $state<HTMLElement | null>(null);

$effect(() => {
  if (!sentinel || typeof IntersectionObserver === "undefined") return;
  const io = new IntersectionObserver(
    (entries) => {
      if (entries.some((e) => e.isIntersecting)) list.more();
    },
    { rootMargin: "400px" },
  );
  io.observe(sentinel);
  return () => io.disconnect();
});
</script>

{#if list.error}
  <div class="alert" role="alert"><Icon name="alert" size={20} />{list.error}</div>
  <button class="btn-secondary retry" onclick={() => list.retry()}>Try again</button>
{/if}
{#if list.loading}<p class="loading" aria-busy="true">Loading…</p>{/if}
<div bind:this={sentinel} class="sentinel" aria-hidden="true"></div>

<style>
  .alert,
  .retry {
    margin: 12px 16px 0;
  }
  .loading {
    margin: 16px 0;
    text-align: center;
    font-size: 14px;
    color: var(--muted);
  }
  .sentinel {
    height: 1px;
  }
</style>
