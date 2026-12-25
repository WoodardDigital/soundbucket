<script lang="ts">
import { goto } from "$app/navigation";
import { artistsLine, coverColors, formatSpoken, formatTrackTime } from "$lib/format";
import AddToPlaylistSheet from "$lib/music/AddToPlaylistSheet.svelte";
import HeartButton from "$lib/music/HeartButton.svelte";
import { likeMenuItem } from "$lib/music/like-menu";
import RowMenu from "$lib/music/RowMenu.svelte";
import { radioMenuItem, trackSeed } from "$lib/music/radio-menu";
import { musicDownloads } from "$lib/offline/music-downloads.svelte";
import { player } from "$lib/player/engine.svelte";
import { musicPlayer } from "$lib/player/music-engine.svelte";
import { shareMenuItems } from "$lib/shares/menu";
import { trackShareTarget } from "$lib/shares/targets";
import Cover from "./Cover.svelte";
import Icon from "./Icon.svelte";

const track = $derived(musicPlayer.current);
const ctx = $derived(musicPlayer.context);
const colors = $derived(coverColors(track?.albumTitle ?? ""));
const downloaded = $derived(track ? musicDownloads.isTrackDownloaded(track.id) : false);
const contextWord = $derived(
  ctx?.type === "radio" ? "radio" : ctx?.type === "playlist" ? "playlist" : "album",
);
const liked = $derived(ctx?.type === "liked");
const fromLine = $derived(
  ctx?.virtual
    ? "Playing from Downloaded"
    : liked
      ? "Playing from Liked Songs"
      : `Playing from ${contextWord} · ${ctx?.name ?? ""}`,
);
const upNextTitle = $derived(
  ctx?.virtual
    ? "Up next from Downloaded"
    : liked
      ? "Up next from Liked Songs"
      : `Up next from this ${contextWord}`,
);

let collapseBtn = $state<HTMLButtonElement | null>(null);
let menuOpen = $state(false);
let addOpen = $state(false);
let expanded = $state(false);
let preview = $state<number | null>(null);

const duration = $derived(musicPlayer.durationMs || track?.durationMs || 0);
const value = $derived(Math.min(preview ?? musicPlayer.positionMs, duration));
const pct = $derived(duration > 0 ? (value / duration) * 100 : 0);
const rows = $derived(expanded ? musicPlayer.remaining : musicPlayer.upNext);
const hasMore = $derived(musicPlayer.remaining.length > musicPlayer.upNext.length);

$effect(() => {
  const previous = document.activeElement;
  collapseBtn?.focus();
  return () => {
    if (previous instanceof HTMLElement) previous.focus();
  };
});

function onkeydown(e: KeyboardEvent) {
  if (e.key === "Escape" && !menuOpen && !addOpen) {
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
  musicPlayer.seekTo(v);
}
function go(href: string) {
  player.closeFull();
  void goto(href);
}
const menuItems = $derived(
  track
    ? [
        { label: "Add to playlist", icon: "playlist-add", onselect: () => (addOpen = true) },
        likeMenuItem(track.id),
        radioMenuItem(trackSeed(track.id)),
        ...shareMenuItems(trackShareTarget(track)),
        {
          label: "Go to album",
          icon: "album",
          onselect: () => go(`/music/albums/${track.albumId}`),
        },
        {
          label: "Go to artist",
          icon: "music",
          onselect: () => go(`/music/artists/${(track.artists[0] ?? track.albumArtist).id}`),
        },
      ]
    : [],
);
const shuffleLabel = $derived(
  musicPlayer.shuffle ? "Shuffle on, tap to turn off" : "Shuffle off, tap to turn on",
);
const repeatLabel = $derived(
  musicPlayer.repeat === "off"
    ? "Repeat off, tap to change"
    : musicPlayer.repeat === "all"
      ? "Repeat all, tap to change"
      : "Repeat one, tap to change",
);
</script>

<svelte:window {onkeydown} />

{#if track}
  <div
    class="overlay"
    role="dialog"
    aria-label="Now playing"
    aria-modal="true"
    aria-busy={musicPlayer.busy}
    style="background: linear-gradient(color-mix(in srgb, {colors.bg} 55%, var(--bg)) 0, var(--bg) 560px)"
  >
    <div class="top">
      <button class="icon-btn" bind:this={collapseBtn} aria-label="Minimise player" onclick={() => player.closeFull()}>
        <Icon name="down" />
      </button>
      <span class="from">{fromLine}</span>
      <button class="icon-btn" aria-label="More options" onclick={() => (menuOpen = true)}>
        <Icon name="more" />
      </button>
    </div>

    <div class="scroll">
      {#if musicPlayer.autoplayFrom}
        <div class="autoplay" role="status">
          <span class="atext">Autoplay: similar to {musicPlayer.autoplayFrom}</span>
          <button class="ax" aria-label="Stop autoplay" onclick={() => musicPlayer.stopAutoplay()}>×</button>
        </div>
      {/if}
      <div class="art">
        <div class="cover"><Cover id={track.albumId} title={track.albumTitle} coverHash={track.coverHash} size="full" radius={6} /></div>
      </div>

      <div class="meta">
        <div class="titles">
          <h1>
            {track.title}
            {#if downloaded}
              <span class="dl"><Icon name="check-circle" size={18} label="Downloaded" /></span>
            {/if}
          </h1>
          <p class="artist">
            <a href={`/music/artists/${(track.artists[0] ?? track.albumArtist).id}`} onclick={(e) => { e.preventDefault(); go(`/music/artists/${(track.artists[0] ?? track.albumArtist).id}`); }}>{artistsLine(track.artists)}</a>
          </p>
        </div>
        <HeartButton trackId={track.id} size={24} />
        <button class="add" aria-label="Add to playlist" onclick={() => (addOpen = true)}>
          <Icon name="playlist-add" />
        </button>
      </div>

      {#if musicPlayer.error}
        <div class="alert err" role="alert">
          <span class="msg">{musicPlayer.error}</span>
          <button class="retry" onclick={() => void musicPlayer.play()}>Retry</button>
        </div>
      {/if}

      <div class="scrub" class:busy={musicPlayer.loading}>
        <input
          type="range"
          class="range"
          aria-label="Track position"
          min="0"
          max={Math.max(1, duration)}
          step="1000"
          value={value}
          aria-valuetext="{formatSpoken(value)} of {formatSpoken(duration)}"
          style="--pct: {pct}%"
          {oninput}
          {onchange}
        />
        <div class="times">
          <span>{formatTrackTime(value)}</span>
          <span>-{formatTrackTime(Math.max(0, duration - value))}</span>
        </div>
      </div>

      <div class="transport">
        <button class="t48 shuffle" class:on={musicPlayer.shuffle} aria-pressed={musicPlayer.shuffle} aria-label={shuffleLabel} onclick={() => musicPlayer.toggleShuffle()}>
          <Icon name="shuffle" />
          {#if musicPlayer.shuffle}<span class="dot" data-testid="shuffle-dot"></span>{/if}
        </button>
        <button class="t52" aria-label="Previous track" onclick={() => void musicPlayer.previous()}>
          <Icon name="prev-chapter" size={30} />
        </button>
        <button
          class="big"
          class:waiting={musicPlayer.busy}
          aria-label={musicPlayer.playing ? "Pause" : "Play"}
          onclick={() => musicPlayer.toggle()}
        >
          <Icon name={musicPlayer.playing ? "pause-fill" : "play"} size={32} />
        </button>
        <button class="t52" aria-label="Next track" onclick={() => void musicPlayer.next()}>
          <Icon name="next-chapter" size={30} />
        </button>
        <button class="t48 repeat" class:on={musicPlayer.repeat !== "off"} aria-label={repeatLabel} onclick={() => musicPlayer.cycleRepeat()}>
          <Icon name="repeat" />
          {#if musicPlayer.repeat === "one"}<span class="badge" data-testid="repeat-badge">1</span>{/if}
        </button>
      </div>

      <section class="next" aria-label="Up next">
        <h2>{upNextTitle}</h2>
        {#if musicPlayer.repeat === "one"}
          <p class="empty">Repeating this song</p>
        {:else if rows.length === 0}
          <p class="empty">Nothing else is queued.</p>
        {:else}
          <ul class:scrollable={expanded}>
            {#each rows as r (r.pos)}
              <li>
                <button class="row" onclick={() => void musicPlayer.jumpToOrder(r.pos)}>
                  <span class="rthumb"><Cover id={r.track.albumId} title={r.track.albumTitle} coverHash={r.track.coverHash} radius={4} fontSize={8} /></span>
                  <span class="rtext">
                    <span class="rt">{r.track.title}</span>
                    <span class="rs">{artistsLine(r.track.artists)}</span>
                  </span>
                  <span class="rd">{formatTrackTime(r.track.durationMs)}</span>
                </button>
              </li>
            {/each}
          </ul>
          {#if hasMore || expanded}
            <button class="showall" aria-expanded={expanded} onclick={() => (expanded = !expanded)}>
              {expanded ? "Show fewer" : "Show all"}
            </button>
          {/if}
        {/if}
      </section>
    </div>
  </div>

  <RowMenu bind:open={menuOpen} title="More" items={menuItems} />
  <AddToPlaylistSheet bind:open={addOpen} target={{ kind: "track", track }} />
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
  .autoplay {
    display: flex;
    align-items: center;
    gap: 8px;
    margin: 4px 0 8px;
    padding-left: 14px;
    border-radius: 999px;
    background: var(--chip);
    color: var(--text-2);
    font-size: 13px;
  }
  .atext {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .ax {
    width: 48px;
    height: 48px;
    flex: none;
    font-size: 22px;
    color: var(--text);
  }
  .from {
    font-size: 12px;
    font-weight: 600;
    text-align: center;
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
    padding: 12px 24px 0;
  }
  .cover {
    width: min(272px, 100%, 36dvh);
    box-shadow: 0 16px 40px rgba(0, 0, 0, 0.45);
    border-radius: 6px;
  }
  .meta {
    padding: 20px 16px 0 24px;
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .titles {
    flex: 1;
    min-width: 0;
  }
  h1 {
    margin: 0;
    font-family: var(--font-display);
    font-size: 24px;
    font-weight: 700;
    letter-spacing: -0.01em;
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .dl {
    display: flex;
    color: var(--accent-text);
  }
  .artist {
    margin: 4px 0 0;
    font-size: 14px;
    color: var(--text-2);
  }
  .artist a {
    display: inline-block;
    min-height: 24px;
  }
  .add {
    width: 48px;
    height: 48px;
    flex: none;
    display: flex;
    align-items: center;
    justify-content: center;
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
  .transport {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 8px 12px 0;
  }
  .transport button {
    display: flex;
    align-items: center;
    justify-content: center;
    position: relative;
  }
  .t48 {
    width: 48px;
    height: 48px;
  }
  .t52 {
    width: 52px;
    height: 52px;
  }
  .t48.on {
    color: var(--accent-text);
  }
  .dot {
    position: absolute;
    bottom: 6px;
    left: 50%;
    width: 4px;
    height: 4px;
    margin-left: -2px;
    border-radius: 50%;
    background: var(--accent);
  }
  .badge {
    position: absolute;
    top: 8px;
    right: 6px;
    font-size: 10px;
    font-weight: 700;
    color: var(--accent-text);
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
  .next {
    margin: 20px 16px 0;
    background: var(--surface-2);
    border-radius: 8px;
    padding-bottom: 4px;
  }
  h2 {
    margin: 0;
    padding: 8px 14px 4px;
    font-family: var(--font-display);
    font-size: 15px;
    font-weight: 700;
  }
  .next ul {
    list-style: none;
    margin: 0;
    padding: 0;
  }
  .next ul.scrollable {
    max-height: 320px;
    overflow-y: auto;
  }
  .row {
    width: 100%;
    min-height: 56px;
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 4px 14px;
    text-align: left;
  }
  .rthumb {
    width: 40px;
    flex: none;
  }
  .rtext {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
  }
  .rt {
    font-size: 14px;
    font-weight: 600;
  }
  .rs {
    font-size: 12px;
    color: var(--muted);
  }
  .rt,
  .rs {
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
  }
  .rd {
    font-size: 12px;
    color: var(--text-2);
    font-variant-numeric: tabular-nums;
  }
  .empty {
    margin: 0;
    padding: 8px 14px 12px;
    font-size: 13px;
    color: var(--muted);
  }
  .showall {
    width: 100%;
    min-height: 48px;
    font-size: 13px;
    font-weight: 700;
    color: var(--accent-text);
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
    .scroll > .next {
      width: calc(100% - 32px);
      box-sizing: border-box;
    }
    .cover {
      width: min(400px, 100%, 44dvh);
    }
  }
  /* Desktop: art left, controls and queue right. */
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
    .scroll > .next {
      width: auto;
      margin: 20px 16px 0;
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
