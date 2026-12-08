<script lang="ts">
import { type YoutubeOptions, YT_BACKFILL_MAX, YT_MAX_MINUTES } from "./api";

/** Per-source options (spec 9.9): audio only, longest episode, skip Shorts, backfill. */
let {
  options = $bindable(),
  showBackfill = true,
}: { options: YoutubeOptions; showBackfill?: boolean } = $props();

// The longest-episode box is text so it can be empty ("no limit").
let maxText = $state(options.maxMinutes === null ? "" : String(options.maxMinutes));
function onMax() {
  const t = maxText.trim();
  options.maxMinutes = t === "" ? null : /^\d+$/.test(t) ? Number(t) : Number.NaN;
}
const maxBad = $derived(
  options.maxMinutes !== null &&
    (!Number.isInteger(options.maxMinutes) ||
      options.maxMinutes < 1 ||
      options.maxMinutes > YT_MAX_MINUTES),
);
const backfillBad = $derived(
  !Number.isInteger(options.backfill) || options.backfill < 0 || options.backfill > YT_BACKFILL_MAX,
);
</script>

<div class="opts">
  <label class="check">
    <input type="checkbox" bind:checked={options.skipShorts} />
    <span class="t"><span class="l">Skip Shorts</span><span class="h">Leave out videos shorter than a minute.</span></span>
  </label>
  <label class="check">
    <input type="checkbox" bind:checked={options.audioOnly} />
    <span class="t"><span class="l">Audio only</span><span class="h">Turn off to keep the video as well. Takes much more space.</span></span>
  </label>
  <div class="field">
    <label for="yt-max">Longest episode (minutes)</label>
    <input
      id="yt-max"
      class="input"
      class:invalid={maxBad}
      inputmode="numeric"
      placeholder="No limit"
      bind:value={maxText}
      oninput={onMax}
    />
    {#if maxBad}<p class="err" role="alert">Use a whole number from 1 to {YT_MAX_MINUTES}, or leave it empty.</p>{/if}
  </div>
  {#if showBackfill}
    <div class="field">
      <label for="yt-backfill">Past videos to fetch</label>
      <input
        id="yt-backfill"
        class="input"
        class:invalid={backfillBad}
        type="number"
        min="0"
        max={YT_BACKFILL_MAX}
        bind:value={options.backfill}
      />
      {#if backfillBad}<p class="err" role="alert">Use a number from 0 to {YT_BACKFILL_MAX}.</p>{/if}
    </div>
  {/if}
</div>

<style>
  .opts {
    display: flex;
    flex-direction: column;
    gap: 10px;
    margin-top: 12px;
  }
  .check {
    display: flex;
    align-items: flex-start;
    gap: 12px;
    min-height: 44px;
    cursor: pointer;
  }
  .check input {
    width: 20px;
    height: 20px;
    margin-top: 2px;
    accent-color: var(--accent);
    flex: none;
  }
  .t {
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .l {
    font-size: 14px;
    font-weight: 600;
  }
  .h {
    font-size: 12px;
    color: var(--muted);
  }
  .field label {
    display: block;
    margin: 4px 0 6px;
    font-size: 12px;
    font-weight: 600;
    color: var(--text-2);
  }
  .input {
    height: 44px;
    background: var(--bg);
    border-color: var(--border-strong);
    font-size: 14px;
  }
  .err {
    margin: 6px 0 0;
    font-size: 12px;
    font-weight: 600;
    color: var(--danger-text);
  }
</style>
