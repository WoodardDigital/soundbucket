<script lang="ts">
import { session } from "$lib/auth/session.svelte";
import type { Selection } from "$lib/music/selection.svelte";
import { toast } from "$lib/ui/toast.svelte";

/**
 * Sticky action bar for episode multi-select. Escape or Cancel leaves the mode. "Remove from Home"
 * shows only on Home and, like every server-only action, is off while offline. Marking played is a
 * queued progress write per episode, so it works offline too.
 */
let {
  sel,
  ids,
  onplayed,
  onremovehome,
}: {
  sel: Selection;
  /** Every selectable row, for Select all. */
  ids: string[];
  onplayed: (played: boolean) => void;
  onremovehome?: () => void;
} = $props();

const allPicked = $derived(ids.length > 0 && ids.every((id) => sel.has(id)));

function selectAll() {
  const wanted = ids.filter((id) => !sel.has(id)).length;
  if (sel.selectAll(ids) < wanted) toast.show(`${sel.max} episodes is the most at once`);
}

function onkeydown(e: KeyboardEvent) {
  if (!sel.active || e.key !== "Escape" || e.defaultPrevented) return;
  e.preventDefault();
  sel.exit();
}
</script>

<svelte:window {onkeydown} />

{#if sel.active}
  <div class="selbar" role="toolbar" aria-label="Selected episodes">
    <p class="count" role="status" aria-live="polite">
      {sel.count === 0 ? "Select episodes" : `${sel.count} selected`}
    </p>
    <div class="btns">
      <button class="link" disabled={allPicked} onclick={selectAll}>Select all</button>
      <button class="link" onclick={() => sel.exit()}>Cancel</button>
      <button class="btn-secondary act" disabled={sel.count === 0} onclick={() => onplayed(false)}>Mark unplayed</button>
      <button class="btn-primary act" disabled={sel.count === 0} onclick={() => onplayed(true)}>Mark played</button>
      {#if onremovehome}
        <button class="btn-secondary act" disabled={sel.count === 0 || session.offline} onclick={onremovehome}>Remove from Home</button>
      {/if}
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
