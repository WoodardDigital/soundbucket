<script lang="ts">
import { formatClock } from "$lib/format";
import { player } from "$lib/player/engine.svelte";
import { CATEGORY_COLOR, CATEGORY_LABEL } from "$lib/player/skip";
import Sheet from "./Sheet.svelte";

/** Segments of the playing episode: report one ("Not an ad / wrong place") or turn it off for good. */
let { open, onclose }: { open: boolean; onclose: () => void } = $props();
let busy = $state(false);

async function run(fn: () => Promise<void>) {
  if (busy) return;
  busy = true;
  try {
    await fn();
  } finally {
    busy = false;
  }
}
</script>

<Sheet {open} title="Skipped parts" {onclose}>
  {#if player.segments.length === 0}
    <p class="empty">Nothing to skip in this episode.</p>
  {:else}
    <ul class="list">
      {#each player.segments as seg (seg.id)}
        <li class="seg">
          <div class="what">
            <span class="dot" style="background: {CATEGORY_COLOR[seg.category]}" aria-hidden="true"></span>
            <span class="name">{CATEGORY_LABEL[seg.category]}</span>
            <span class="when">{formatClock(seg.startMs)} to {formatClock(seg.endMs)}</span>
          </div>
          <div class="acts">
            <button class="pill" disabled={busy} onclick={() => void run(() => player.reportSegment(seg, "not_an_ad"))}>Not an ad</button>
            <button class="pill" disabled={busy} onclick={() => void run(() => player.reportSegment(seg, "wrong_place"))}>Wrong place</button>
            <button class="pill" disabled={busy} onclick={() => void run(() => player.turnOffSegment(seg))}>Turn off this segment</button>
          </div>
        </li>
      {/each}
    </ul>
    <p class="note">Turning a segment off only changes it for you. Reports help the server hide bad ones for everyone.</p>
  {/if}
</Sheet>

<style>
  .list {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 14px;
  }
  .what {
    display: flex;
    align-items: center;
    gap: 8px;
    font-size: 14px;
  }
  .dot {
    width: 10px;
    height: 10px;
    border-radius: 50%;
    flex: none;
  }
  .name {
    font-weight: 700;
  }
  .when {
    color: var(--text-2);
    font-variant-numeric: tabular-nums;
  }
  .acts {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    margin-top: 8px;
  }
  .pill {
    min-height: 44px;
    padding: 0 14px;
    border-radius: 22px;
    background: var(--chip);
    font-size: 13px;
    font-weight: 700;
  }
  .pill:disabled {
    opacity: 0.5;
  }
  .note,
  .empty {
    margin: 14px 0 0;
    font-size: 12px;
    color: var(--muted);
  }
</style>
