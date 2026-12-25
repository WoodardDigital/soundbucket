<script lang="ts">
import { session } from "$lib/auth/session.svelte";
import { authorsLine, coverColors, formatClock, formatLeft, formatSpoken } from "$lib/format";
import { downloads } from "$lib/offline/downloads.svelte";
import { SKIP_BACK_MS, SKIP_FORWARD_MS, sleepLabel, speedLabel } from "$lib/player/controls";
import { player } from "$lib/player/engine.svelte";
import { isSermonLibrary } from "$lib/sermons";
import { sharesStore } from "$lib/shares/store.svelte";
import { spokenShareTarget } from "$lib/shares/targets";
import ChapterList from "./ChapterList.svelte";
import Cover from "./Cover.svelte";
import Icon from "./Icon.svelte";
import Sheet from "./Sheet.svelte";

const item = $derived(player.item);
const scope = $derived(player.scope);
const hasChapters = $derived(scope.number !== null);
const chapterTitle = $derived(
  hasChapters ? (scope.title ?? `Chapter ${scope.number}`) : (item?.title ?? ""),
);
const colors = $derived(coverColors(item?.title ?? ""));

let collapseBtn = $state<HTMLButtonElement | null>(null);
let sheetOpen = $state(false);
/** Chapter-relative value while the thumb is being dragged, else null. */
let preview = $state<number | null>(null);

const value = $derived(Math.min(preview ?? scope.positionMs, scope.durationMs));
const pct = $derived(scope.durationMs > 0 ? (value / scope.durationMs) * 100 : 0);
const sleepOn = $derived(player.sleep.mode !== "off");
const sleepCaption = $derived(sleepOn ? sleepLabel(player.sleep) : "Sleep timer");

$effect(() => {
  const previous = document.activeElement;
  collapseBtn?.focus();
  return () => {
    if (previous instanceof HTMLElement) previous.focus();
  };
});

function onkeydown(e: KeyboardEvent) {
  if (e.key === "Escape" && !sheetOpen) {
    e.preventDefault();
    player.closeFull();
  }
}

function oninput(e: Event) {
  preview = Number((e.currentTarget as HTMLInputElement).value);
}
function onchange(e: Event) {
  const v = Number((e.currentTarget as HTMLInputElement).value);
  preview = null;
  void player.seekTo(scope.startMs + v);
}
function pickChapter(startMs: number) {
  sheetOpen = false;
  void player.seekTo(startMs).then(() => player.play());
}
</script>

<svelte:window {onkeydown} />

{#if item}
  <div
    class="overlay"
    role="dialog"
    aria-label="Now playing"
    aria-modal="true"
    aria-busy={player.busy}
    style="background: linear-gradient(color-mix(in srgb, {colors.bg} 55%, var(--bg)) 0, var(--bg) 560px)"
  >
    <div class="top">
      <button class="icon-btn" bind:this={collapseBtn} aria-label="Minimise player" onclick={() => player.closeFull()}>
        <Icon name="down" />
      </button>
      <span class="booktitle">{item.title}</span>
      <button class="icon-btn" aria-label="Chapters" onclick={() => (sheetOpen = true)}>
        <Icon name="list" />
      </button>
    </div>

    <div class="scroll">
      <div class="art">
        <div class="cover"><Cover id={item.id} title={item.title} coverHash={item.coverHash} size="full" radius={6} /></div>
      </div>

      <div class="meta">
        <h1>{chapterTitle}</h1>
        {#if isSermonLibrary(item.libraryId)}
          <a class="viewlink" href={`/sermons/${item.id}`} onclick={() => player.closeFull()}>View sermon</a>
        {/if}
        <p class="author">
          {authorsLine(item.authors)}
          {#if downloads.isDownloaded(item.id)}
            <span class="dl"><Icon name="check-circle" size={18} label="Downloaded" /></span>
          {/if}
        </p>
      </div>

      {#if player.error}
        <div class="alert err" role="alert">
          <span class="msg">{player.error}</span>
          <button class="retry" onclick={() => void player.play()}>Retry</button>
        </div>
      {/if}

      <div class="scrub" class:busy={player.loading}>
        <input
          type="range"
          class="range"
          aria-label={hasChapters ? "Chapter position" : "Book position"}
          min="0"
          max={Math.max(1, scope.durationMs)}
          step="1000"
          value={value}
          aria-valuetext="{formatSpoken(value)} of {formatSpoken(scope.durationMs)}"
          style="--pct: {pct}%"
          {oninput}
          {onchange}
        />
        <div class="times">
          <span>{formatClock(value)}</span>
          <span>-{formatClock(Math.max(0, scope.durationMs - value))}</span>
        </div>
        <p class="book">Book: {player.percent}% · {formatLeft(player.leftMs)}</p>
      </div>

      <div class="transport">
        <button class="t48" aria-label="Previous chapter" onclick={() => void player.previousChapter()}>
          <Icon name="prev-chapter" />
        </button>
        <button class="t52" aria-label="Back 15 seconds" onclick={() => player.skip(-SKIP_BACK_MS)}>
          <Icon name="skip-back-15" size={32} />
        </button>
        <button
          class="big"
          class:waiting={player.busy}
          aria-label={player.playing ? "Pause" : "Play"}
          onclick={() => player.toggle()}
        >
          <Icon name={player.playing ? "pause-fill" : "play"} size={32} />
        </button>
        <button class="t52" aria-label="Forward 30 seconds" onclick={() => player.skip(SKIP_FORWARD_MS)}>
          <Icon name="skip-forward-30" size={32} />
        </button>
        <button class="t48" aria-label="Next chapter" onclick={() => void player.nextChapter()}>
          <Icon name="next-chapter" />
        </button>
      </div>

      <div class="extras">
        <button
          class="ex"
          class:on={player.speed !== 1}
          aria-label="Playback speed {speedLabel(player.speed)}, tap to change"
          onclick={() => player.cycleSpeed()}
        >
          <span class="spd">{speedLabel(player.speed)}</span><span class="cap">Speed</span>
        </button>
        <button
          class="ex"
          class:on={sleepOn}
          aria-label="{sleepLabel(player.sleep)}, tap to change"
          onclick={() => player.cycleSleep()}
        >
          <Icon name="moon" /><span class="cap">{sleepCaption}</span>
        </button>
        <button class="ex" aria-label="Add bookmark" onclick={() => void player.addBookmark()}>
          <Icon name="bookmark" /><span class="cap">Bookmark</span>
        </button>
        <button class="ex" aria-label="Chapters" onclick={() => (sheetOpen = true)}>
          <Icon name="list" /><span class="cap">Chapters</span>
        </button>
        {#if sharesStore.enabled && player.target}
          <button class="ex" disabled={session.offline} aria-label="Share a clip" onclick={() => player.target && sharesStore.open(spokenShareTarget(player.target))}>
            <Icon name="share" /><span class="cap">Share</span>
          </button>
        {/if}
      </div>
    </div>
  </div>

  <Sheet open={sheetOpen} title="Chapters" onclose={() => (sheetOpen = false)}>
    <ChapterList chapters={player.chapters} currentIndex={player.chapterIndex} onselect={pickChapter} />
  </Sheet>
{/if}

<style>
  .overlay {
    position: fixed;
    inset: 0;
    z-index: 50;
    max-width: var(--col);
    margin: 0 auto;
    display: flex;
    flex-direction: column;
    color: var(--text);
    padding-top: env(safe-area-inset-top);
    animation: rise 0.22s ease-out;
  }
  @keyframes rise {
    from {
      transform: translateY(24px);
      opacity: 0;
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .overlay {
      animation: none;
    }
    * {
      transition: none !important;
    }
  }
  .top {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 8px 8px 0;
    flex: none;
  }
  .icon-btn {
    width: 48px;
    height: 48px;
    display: flex;
    align-items: center;
    justify-content: center;
  }
  .booktitle {
    font-size: 12px;
    font-weight: 600;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
    min-width: 0;
  }
  .scroll {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    padding-bottom: calc(16px + env(safe-area-inset-bottom));
  }
  .art {
    display: flex;
    justify-content: center;
    padding: 16px 24px 0;
  }
  .cover {
    width: min(300px, 100%, 40dvh);
    box-shadow: 0 16px 40px rgba(0, 0, 0, 0.45);
    border-radius: 6px;
  }
  .meta {
    padding: 22px 24px 0;
  }
  h1 {
    margin: 0;
    font-family: var(--font-display);
    font-size: 24px;
    font-weight: 700;
    letter-spacing: -0.01em;
  }
  .viewlink { display: inline-block; margin-top: 4px; font-size: 13px; color: var(--accent-text); }
  .author {
    margin: 4px 0 0;
    font-size: 14px;
    color: var(--text-2);
    display: flex;
    align-items: center;
    gap: 6px;
  }
  .dl {
    display: flex;
    color: var(--accent-text);
  }
  .err {
    margin: 12px 24px 0;
    justify-content: space-between;
  }
  .retry {
    min-height: 48px;
    padding: 0 12px;
    font-weight: 700;
    color: var(--danger-text);
    text-decoration: underline;
  }
  .scrub {
    padding: 10px 24px 0;
  }
  .scrub.busy {
    opacity: 0.7;
  }
  .range {
    -webkit-appearance: none;
    appearance: none;
    display: block;
    width: 100%;
    height: 48px;
    margin: 0;
    background: transparent;
    cursor: pointer;
    --pct: 0%;
  }
  .range::-webkit-slider-runnable-track {
    height: 4px;
    border-radius: 2px;
    background: linear-gradient(to right, var(--accent) var(--pct), rgba(255, 255, 255, 0.2) var(--pct));
  }
  .range::-moz-range-track {
    height: 4px;
    border-radius: 2px;
    background: rgba(255, 255, 255, 0.2);
  }
  .range::-moz-range-progress {
    height: 4px;
    border-radius: 2px;
    background: var(--accent);
  }
  .range::-webkit-slider-thumb {
    -webkit-appearance: none;
    width: 14px;
    height: 14px;
    margin-top: -5px;
    border-radius: 50%;
    border: 0;
    background: var(--accent);
  }
  .range::-moz-range-thumb {
    width: 14px;
    height: 14px;
    border-radius: 50%;
    border: 0;
    background: var(--accent);
  }
  .times {
    display: flex;
    justify-content: space-between;
    font-size: 12px;
    color: var(--text-2);
    font-variant-numeric: tabular-nums;
    margin-top: -6px;
  }
  .book {
    margin: 8px 0 0;
    text-align: center;
    font-size: 12px;
    color: var(--muted);
  }
  .transport {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 8px 16px 0;
  }
  .transport button {
    display: flex;
    align-items: center;
    justify-content: center;
  }
  .t48 {
    width: 48px;
    height: 48px;
  }
  .t52 {
    width: 52px;
    height: 52px;
  }
  .big {
    width: 72px;
    height: 72px;
    border-radius: 50%;
    background: var(--accent);
    color: var(--on-accent);
  }
  /* the ring sits outside the filled button */
  .big.waiting::after {
    inset: -6px;
    color: var(--accent);
  }
  .extras {
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    padding: 18px 12px 0;
  }
  .ex {
    min-height: 56px;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 4px;
    color: var(--text);
  }
  .ex.on {
    color: var(--accent-text);
  }
  .spd {
    height: 24px;
    display: flex;
    align-items: center;
    font-size: 15px;
    font-weight: 700;
  }
  .cap {
    font-size: 11px;
    font-weight: 600;
    text-align: center;
  }
  :global(:root[data-theme="classic"]) .range::-webkit-slider-runnable-track {
    background: linear-gradient(to right, var(--accent) var(--pct), var(--border) var(--pct));
  }
  :global(:root[data-theme="classic"]) .range::-moz-range-track {
    background: var(--border);
  }
  :global(:root[data-theme="classic"]) .cover {
    box-shadow: var(--card-shadow);
  }

  /* Tablet: full-width backdrop, centred larger column. */
  @media (min-width: 700px) {
    .overlay {
      max-width: none;
    }
    .top,
    .scroll > * {
      max-width: 820px;
      margin-left: auto;
      margin-right: auto;
    }
    .top {
      width: 100%;
      box-sizing: border-box;
    }
    .cover {
      width: min(420px, 100%, 48dvh);
    }
  }
  /* Desktop: art left, controls right. */
  @media (min-width: 1100px) {
    .top {
      max-width: 1100px;
    }
    .scroll {
      display: grid;
      grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
      grid-auto-rows: min-content;
      align-content: center;
      column-gap: 32px;
      max-width: 1100px;
      width: 100%;
      box-sizing: border-box;
      margin: 0 auto;
    }
    .scroll > * {
      max-width: none;
      margin-left: 0;
      margin-right: 0;
      grid-column: 2;
    }
    .scroll > .art {
      grid-column: 1;
      grid-row: 1 / span 6;
      align-self: center;
    }
    .cover {
      width: min(480px, 100%, 62dvh);
    }
    .meta {
      padding-top: 0;
    }
    .err {
      margin-left: 24px;
      margin-right: 24px;
    }
  }
</style>
