<script lang="ts">
import type { Chapter } from "@soundbucket/api";
import { formatDuration } from "../format";

/**
 * Chapter list shared by Book detail and the player's Chapters sheet. The current chapter is in the
 * accent colour, finished ones are muted. `onselect` gets the chapter's start in ms.
 */
let {
  chapters,
  currentIndex,
  onselect,
}: { chapters: Chapter[]; currentIndex: number; onselect: (startMs: number) => void } = $props();
</script>

{#if chapters.length === 0}
  <p class="empty">No chapters. Use the player to seek.</p>
{:else}
  <ol class="list">
    {#each chapters as c, i (c.idx)}
      <li>
        <button
          class="row"
          class:current={i === currentIndex}
          class:done={i < currentIndex}
          aria-current={i === currentIndex ? "true" : undefined}
          onclick={() => onselect(c.startMs)}
        >
          <span class="n">{i + 1}</span>
          <span class="t">{c.title}</span>
          <span class="d">{formatDuration(c.endMs - c.startMs)}</span>
        </button>
      </li>
    {/each}
  </ol>
{/if}

<style>
  .list {
    list-style: none;
    margin: 0;
    padding: 0;
  }
  .row {
    width: 100%;
    min-height: 48px;
    display: flex;
    align-items: center;
    gap: 12px;
    text-align: left;
    padding: 6px 0;
    border-bottom: 1px solid var(--border);
    color: var(--text);
  }
  .n {
    width: 28px;
    flex: none;
    color: var(--muted);
    font-size: 13px;
    font-variant-numeric: tabular-nums;
  }
  .t {
    flex: 1;
    min-width: 0;
    font-size: 15px;
    font-weight: 500;
  }
  .d {
    color: var(--muted);
    font-size: 13px;
    flex: none;
  }
  .current .t,
  .current .n {
    color: var(--accent-text);
    font-weight: 700;
  }
  .done .t,
  .done .n,
  .done .d {
    color: var(--dim);
  }
  .empty {
    color: var(--muted);
    padding: 16px 0;
  }
</style>
