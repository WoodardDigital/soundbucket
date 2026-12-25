<script lang="ts">
import { formatLeft } from "$lib/format";
import { episodeDownloads } from "$lib/offline/episode-downloads.svelte";
import { SKIP_BACK_MS, SKIP_FORWARD_MS } from "$lib/player/controls";
import { player } from "$lib/player/engine.svelte";
import Cover from "./Cover.svelte";
import Icon from "./Icon.svelte";
import PlayerBar, { type BarControl } from "./PlayerBar.svelte";
import ProgressBar from "./ProgressBar.svelte";
import { playerBar } from "./viewport.svelte";

const t = $derived(player.target?.targetType === "episode" ? player.target : null);

function open() {
  player.openFull();
}
function onkeydown(e: KeyboardEvent) {
  if (e.target !== e.currentTarget) return;
  if (e.key === "Enter" || e.key === " ") {
    e.preventDefault();
    open();
  }
}
function toggle(e: MouseEvent) {
  e.stopPropagation();
  player.toggle();
}

const controls = $derived<BarControl[]>([
  {
    id: "back",
    icon: "skip-back-15",
    label: "Back 15 seconds",
    run: () => player.skip(-SKIP_BACK_MS),
  },
  {
    id: "play",
    icon: player.playing ? "pause-fill" : "play",
    label: player.playing ? "Pause" : "Play",
    busy: player.busy,
    run: () => player.toggle(),
    primary: true,
  },
  {
    id: "fwd",
    icon: "skip-forward-30",
    label: "Forward 30 seconds",
    run: () => player.skip(SKIP_FORWARD_MS),
    keep: true,
  },
]);
</script>

{#if t && playerBar.on}
  <PlayerBar
    coverId={t.showId ?? t.id}
    coverTitle={t.showTitle ?? t.title}
    coverHash={t.episode?.coverHash ?? null}
    title={t.title}
    subtitle={t.subtitle}
    pct={player.percent}
    {controls}
    time={formatLeft(player.leftMs)}
    downloaded={episodeDownloads.isDownloaded(t.id)}
    onopen={open}
  />
{:else if t}
  <div class="mini" role="button" tabindex="0" aria-label="Open player: {t.title}" onclick={open} {onkeydown}>
    <span class="thumb">
      <Cover id={t.showId ?? t.id} title={t.showTitle ?? t.title} coverHash={t.episode?.coverHash ?? null} radius={4} fontSize={9} />
    </span>
    <span class="text">
      <span class="t">{t.title}</span>
      <span class="s">{t.subtitle} · {formatLeft(player.leftMs)}</span>
    </span>
    {#if episodeDownloads.isDownloaded(t.id)}
      <span class="dl"><Icon name="check-circle" size={18} label="Downloaded" /></span>
    {/if}
    <button class="play" class:waiting={player.busy} aria-busy={player.busy} aria-label={player.playing ? "Pause" : "Play"} onclick={toggle}>
      <Icon name={player.playing ? "pause-fill" : "play"} size={24} />
    </button>
    <span class="bar"><ProgressBar pct={player.percent} height={2} track="rgba(255,255,255,0.15)" color="var(--text)" /></span>
  </div>
{/if}

<style>
  .mini {
    margin: 0 8px;
    height: 58px;
    border-radius: 8px;
    background: var(--player-bg);
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 0 4px 0 8px;
    position: relative;
    overflow: hidden;
    cursor: pointer;
    color: var(--text);
  }
  .thumb {
    width: 42px;
    flex: none;
  }
  .text {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .t {
    font-size: 13px;
    font-weight: 600;
  }
  .s {
    font-size: 12px;
    color: var(--player-text);
  }
  .t,
  .s {
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .dl {
    display: flex;
    color: var(--accent-text);
  }
  .play {
    width: 48px;
    height: 48px;
    display: flex;
    align-items: center;
    justify-content: center;
    flex: none;
  }
  .bar {
    position: absolute;
    left: 8px;
    right: 8px;
    bottom: 0;
  }
</style>
