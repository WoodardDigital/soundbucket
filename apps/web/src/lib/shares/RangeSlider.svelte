<script lang="ts">
import { formatClock, formatSpoken } from "../format";
import {
  hasOverview,
  keyDeltaMs,
  layout,
  moveWindow,
  msAtFraction,
  NUDGES_MS,
  nudgeEnd,
  nudgeStart,
  type Range,
  seconds,
  setEnd,
  setStart,
  windowEndMs,
  windowStartAtFraction,
} from "./range";

/**
 * The two-handle range picker of the Share sheet. Handles are real sliders (role="slider": arrows
 * move 1 s, PageUp and PageDown 10 s, a drag snaps to whole seconds). A long item shows a thin
 * overview bar; dragging it slides the 10-minute span the handles work in.
 */
let {
  range,
  onrange,
  markerMs = null,
}: {
  range: Range;
  onrange: (next: Range) => void;
  /** Where the preview is, to draw a thin marker. */
  markerMs?: number | null;
} = $props();

let track = $state<HTMLDivElement | null>(null);
let over = $state<HTMLDivElement | null>(null);
let dragging = $state<"start" | "end" | null>(null);

const L = $derived(layout(range));
const overview = $derived(hasOverview(range.durationMs));
const marker = $derived(
  markerMs !== null && markerMs >= range.windowStartMs && markerMs <= windowEndMs(range)
    ? ((markerMs - range.windowStartMs) / range.windowMs) * 100
    : null,
);
const pc = (f: number) => `${Math.max(0, Math.min(1, f)) * 100}%`;

function fraction(el: HTMLElement | null, clientX: number): number {
  if (!el) return 0;
  const r = el.getBoundingClientRect();
  return r.width > 0 ? (clientX - r.left) / r.width : 0;
}

function moveHandle(which: "start" | "end", clientX: number) {
  const ms = msAtFraction(range, fraction(track, clientX));
  onrange(which === "start" ? setStart(range, ms) : setEnd(range, ms));
}

function grab(which: "start" | "end", e: PointerEvent) {
  e.preventDefault();
  e.stopPropagation();
  dragging = which;
  (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
  (e.currentTarget as HTMLElement).focus({ preventScroll: true });
}
function drag(which: "start" | "end", e: PointerEvent) {
  if (dragging === which) moveHandle(which, e.clientX);
}
function release() {
  dragging = null;
}

/** A tap on the bare track moves the nearer handle there. */
function trackDown(e: PointerEvent) {
  const ms = msAtFraction(range, fraction(track, e.clientX));
  const which = Math.abs(ms - range.startMs) <= Math.abs(ms - range.endMs) ? "start" : "end";
  moveHandle(which, e.clientX);
}

function key(which: "start" | "end", e: KeyboardEvent) {
  const d = keyDeltaMs(e.key);
  if (d === null) return;
  e.preventDefault();
  onrange(which === "start" ? nudgeStart(range, d) : nudgeEnd(range, d));
}

let overDrag = false;
function overDown(e: PointerEvent) {
  e.preventDefault();
  overDrag = true;
  (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
  overMove(e);
}
function overMove(e: PointerEvent) {
  if (!overDrag) return;
  onrange(moveWindow(range, windowStartAtFraction(range, fraction(over, e.clientX))));
}
function overUp() {
  overDrag = false;
}
function overKey(e: KeyboardEvent) {
  const d = keyDeltaMs(e.key);
  if (d === null) return;
  e.preventDefault();
  // On the overview, arrows slide the span by a minute and page keys by ten.
  onrange(moveWindow(range, range.windowStartMs + d * 60));
}

const NUDGE_TEXT: Record<number, string> = {
  [-5000]: "−5 s",
  [-1000]: "−1 s",
  1000: "+1 s",
  5000: "+5 s",
};
const nudgeWord = (n: number) => `${seconds(Math.abs(n))} ${n < 0 ? "earlier" : "later"}`;
const length = $derived(range.endMs - range.startMs);
</script>

<div class="picker">
  {#if overview}
    <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
    <div
      class="overview"
      bind:this={over}
      role="slider"
      tabindex="0"
      aria-label="Part of the recording shown below"
      aria-valuemin={0}
      aria-valuemax={range.durationMs - range.windowMs}
      aria-valuenow={range.windowStartMs}
      aria-valuetext="Showing {formatSpoken(range.windowStartMs)} to {formatSpoken(windowEndMs(range))}"
      onpointerdown={overDown}
      onpointermove={overMove}
      onpointerup={overUp}
      onpointercancel={overUp}
      onkeydown={overKey}
      data-testid="overview"
    >
      <span class="owin" style="left: {pc(L.winLeft)}; width: {pc(L.winWidth)}"></span>
      <span class="osel" style="left: {pc(L.overSelLeft)}; width: {pc(L.overSelWidth)}"></span>
    </div>
    <p class="hint">Drag the bar above to show another part of the recording.</p>
  {/if}

  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div class="track" bind:this={track} onpointerdown={trackDown} data-testid="track">
    <span class="rail"></span>
    <span class="fill" style="left: {pc(L.selLeft)}; width: {pc(L.selWidth)}"></span>
    {#if marker !== null}<span class="marker" style="left: {marker}%"></span>{/if}
    <div
      class="thumb"
      class:on={dragging === "start"}
      role="slider"
      tabindex="0"
      aria-label="Clip start"
      aria-orientation="horizontal"
      aria-valuemin={range.windowStartMs}
      aria-valuemax={windowEndMs(range) - range.minMs}
      aria-valuenow={range.startMs}
      aria-valuetext={formatSpoken(range.startMs)}
      style="left: {pc(L.selLeft)}"
      onpointerdown={(e) => grab("start", e)}
      onpointermove={(e) => drag("start", e)}
      onpointerup={release}
      onpointercancel={release}
      onkeydown={(e) => key("start", e)}
      data-testid="start-handle"
    ></div>
    <div
      class="thumb"
      class:on={dragging === "end"}
      role="slider"
      tabindex="0"
      aria-label="Clip end"
      aria-orientation="horizontal"
      aria-valuemin={range.windowStartMs + range.minMs}
      aria-valuemax={windowEndMs(range)}
      aria-valuenow={range.endMs}
      aria-valuetext={formatSpoken(range.endMs)}
      style="left: {pc(L.selLeft + L.selWidth)}"
      onpointerdown={(e) => grab("end", e)}
      onpointermove={(e) => drag("end", e)}
      onpointerup={release}
      onpointercancel={release}
      onkeydown={(e) => key("end", e)}
      data-testid="end-handle"
    ></div>
  </div>

  <div class="scale" aria-hidden="true">
    <span>{formatClock(range.windowStartMs)}</span>
    <span>{formatClock(windowEndMs(range))}</span>
  </div>

  <p class="readout" aria-live="polite" data-testid="readout">
    <span>{formatClock(range.startMs)}</span>
    <span class="to">to</span>
    <span>{formatClock(range.endMs)}</span>
    <span class="len">{seconds(length)}</span>
  </p>

  <div class="nudges">
    {#each [{ id: "start", label: "Start", fn: nudgeStart }, { id: "end", label: "End", fn: nudgeEnd }] as h (h.id)}
      <div class="group" role="group" aria-label="{h.label} of the clip">
        <span class="gl">{h.label}</span>
        {#each NUDGES_MS as n (n)}
          <button
            type="button"
            class="nudge"
            aria-label="{h.label} {nudgeWord(n)}"
            disabled={h.fn(range, n).startMs === range.startMs && h.fn(range, n).endMs === range.endMs}
            onclick={() => onrange(h.fn(range, n))}>{NUDGE_TEXT[n]}</button>
        {/each}
      </div>
    {/each}
  </div>
</div>

<style>
  .picker { display: flex; flex-direction: column; gap: 6px; }
  .overview {
    position: relative; height: 14px; border-radius: 7px; background: var(--chip);
    touch-action: none; cursor: pointer; margin-top: 2px;
  }
  .overview:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
  .owin {
    position: absolute; top: 0; bottom: 0; min-width: 6px; border-radius: 7px;
    border: 2px solid var(--muted); box-sizing: border-box;
  }
  .osel { position: absolute; top: 4px; bottom: 4px; min-width: 2px; border-radius: 3px; background: var(--accent); }
  .hint { margin: 0; font-size: 12px; color: var(--muted); }
  .track { position: relative; height: 44px; margin: 4px 12px 0; touch-action: none; cursor: pointer; }
  .rail { position: absolute; left: 0; right: 0; top: 20px; height: 4px; border-radius: 2px; background: var(--border-strong); }
  .fill { position: absolute; top: 20px; height: 4px; border-radius: 2px; background: var(--accent); }
  .marker { position: absolute; top: 10px; width: 2px; height: 24px; background: var(--text); opacity: 0.7; pointer-events: none; }
  .thumb {
    position: absolute; top: 10px; width: 24px; height: 24px; margin-left: -12px; border-radius: 50%;
    background: var(--accent); border: 3px solid var(--bg); box-shadow: 0 0 0 1px var(--accent);
    box-sizing: border-box; touch-action: none; cursor: grab;
  }
  .thumb.on { cursor: grabbing; transform: scale(1.12); }
  .thumb:focus-visible { outline: 2px solid var(--text); outline-offset: 3px; }
  /* A 44 px touch target around the 24 px handle. */
  .thumb::after { content: ""; position: absolute; inset: -10px; }
  .scale { display: flex; justify-content: space-between; margin: 0 12px; font-size: 11px; color: var(--dim); font-variant-numeric: tabular-nums; }
  .readout {
    margin: 4px 0 0; display: flex; align-items: baseline; justify-content: center; gap: 8px;
    font-size: 18px; font-weight: 700; font-variant-numeric: tabular-nums;
  }
  .to { font-size: 13px; font-weight: 500; color: var(--muted); }
  .len { font-size: 13px; font-weight: 600; color: var(--accent-text); }
  .nudges { display: flex; flex-direction: column; gap: 6px; margin-top: 4px; }
  .group { display: flex; align-items: center; gap: 6px; }
  .gl { width: 44px; font-size: 12px; font-weight: 600; color: var(--muted); }
  .nudge {
    flex: 1; min-height: 44px; border-radius: 22px; background: var(--chip); color: var(--text);
    font-size: 13px; font-weight: 700; font-variant-numeric: tabular-nums;
  }
  .nudge:disabled { opacity: 0.4; }
  @media (prefers-reduced-motion: no-preference) {
    .thumb { transition: transform 0.08s; }
  }
</style>
