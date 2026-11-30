<script lang="ts">
import { compactBytes, freeBytes, usageLine } from "$lib/upload/format";

/** Storage bar for Account and Upload. `max` null means no limit (no bar). */
let {
  used,
  max,
  showFree = false,
}: { used: number; max: number | null; showFree?: boolean } = $props();

const over = $derived(max !== null && used > max);
const pct = $derived(max === null || max <= 0 ? 0 : Math.min(100, (used / max) * 100));
const text = $derived(
  max === null
    ? `${compactBytes(used)} used · No storage limit`
    : showFree && !over
      ? `${usageLine(used, max)} · ${compactBytes(freeBytes(used, max))} free`
      : usageLine(used, max),
);
</script>

<div class="quota" class:over>
  {#if max !== null}
    <span
      class="bar"
      role="progressbar"
      aria-label="Storage used"
      aria-valuemin="0"
      aria-valuemax="100"
      aria-valuenow={Math.round(pct)}
      aria-valuetext={text}
    >
      <span class="fill" style="width: {pct}%"></span>
    </span>
  {/if}
  <span class="txt">{text}</span>
</div>

<style>
  .quota { display: flex; flex-direction: column; gap: 6px; }
  .bar { display: block; height: 6px; border-radius: 3px; background: var(--border); overflow: hidden; }
  .fill { display: block; height: 100%; background: var(--accent); }
  .over .fill { background: var(--bad); }
  .txt { font-size: 12px; color: var(--text-2); }
  .over .txt { color: var(--danger-text); }
</style>
