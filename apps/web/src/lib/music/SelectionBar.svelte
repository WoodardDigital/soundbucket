<script lang="ts">
import { toast } from "../ui/toast.svelte";
import { allLiked, likeAll } from "./like-menu";
import { LIKES_OFFLINE_HINT, likes } from "./likes.svelte";
import type { Selection } from "./selection.svelte";

/**
 * Sticky action bar for a Selection, shown while it is active. Sits at the end of the list's
 * scroller, so it rides just above the mini player. Escape or Clear leaves selection mode.
 */
let {
  sel,
  noun,
  ids,
  onadd,
  onplay,
  disabled = false,
  actionLabel,
  likeIds,
}: {
  /** Songs only: the picked track ids; shows "Like all" (or "Remove all from Liked Songs"). */
  likeIds?: string[];
  sel: Selection;
  noun: "song" | "album" | "request";
  /** Replaces the default "Add N to playlist" button text (the request queue's "Approve N"). */
  actionLabel?: (count: number) => string;
  /** Every loaded row, for Select all. */
  ids: string[];
  onadd: () => void;
  /** Songs only: play the picked songs as a queue. */
  onplay?: () => void;
  /** Adding needs the network. */
  disabled?: boolean;
} = $props();

const plural = $derived(sel.count === 1 ? noun : `${noun}s`);
const addLabel = $derived(
  actionLabel
    ? actionLabel(sel.count)
    : noun === "album"
      ? `Add ${sel.count} ${plural} to playlist`
      : `Add ${sel.count} to playlist`,
);
const allPicked = $derived(ids.length > 0 && ids.every((id) => sel.has(id)));

function selectAll() {
  const wanted = ids.filter((id) => !sel.has(id)).length;
  if (sel.selectAll(ids) < wanted) toast.show(`${sel.max} ${noun}s is the most at once`);
}

function onkeydown(e: KeyboardEvent) {
  if (!sel.active || e.key !== "Escape" || e.defaultPrevented) return;
  // A search field would otherwise clear its text on the same key.
  e.preventDefault();
  sel.exit();
}
</script>

<svelte:window {onkeydown} />

{#if sel.active}
  <div class="selbar" role="toolbar" aria-label={`Selected ${noun}s`}>
    <p class="count" aria-live="polite">
      {sel.count === 0 ? `Select ${noun}s` : `${sel.count} selected`}
    </p>
    <div class="btns">
      <button class="link" disabled={allPicked} onclick={selectAll}>Select all</button>
      <button class="link" onclick={() => sel.exit()}>Clear</button>
      {#if onplay}
        <button class="btn-secondary act" disabled={sel.count === 0} onclick={onplay}>Play</button>
      {/if}
      {#if likeIds}
        <button
          class="btn-secondary act"
          disabled={sel.count === 0 || !likes.canEdit}
          title={likes.canEdit ? undefined : LIKES_OFFLINE_HINT}
          onclick={() => void likeAll(likeIds)}
        >
          {allLiked(likeIds) ? "Remove all from Liked Songs" : "Like all"}
        </button>
      {/if}
      <button class="btn-primary act" disabled={sel.count === 0 || disabled} onclick={onadd}>
        {addLabel}
      </button>
    </div>
  </div>
{/if}

<style>
  .selbar {
    position: sticky;
    bottom: 0;
    z-index: 20;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 4px 12px;
    padding: 8px 16px;
    background: var(--surface);
    border-top: 1px solid var(--border);
    box-shadow: 0 -6px 18px rgba(0, 0, 0, 0.25);
  }
  .count {
    margin: 0;
    font-size: 14px;
    font-weight: 700;
  }
  .btns {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 4px 8px;
  }
  .link {
    min-height: 44px;
    padding: 0 8px;
    font-size: 13px;
    font-weight: 600;
    color: var(--accent-text);
  }
  .link:disabled {
    opacity: 0.45;
  }
  .act {
    width: auto;
    height: 44px;
    padding: 0 16px;
    font-size: 14px;
  }
  .act:disabled {
    opacity: 0.5;
  }
</style>
