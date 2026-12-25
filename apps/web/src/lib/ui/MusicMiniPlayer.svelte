<script lang="ts">
import { artistsLine, formatTrackTime } from "$lib/format";
import { LIKES_OFFLINE_HINT, likes } from "$lib/music/likes.svelte";
import { player } from "$lib/player/engine.svelte";
import { musicPlayer } from "$lib/player/music-engine.svelte";
import Cover from "./Cover.svelte";
import Icon from "./Icon.svelte";
import PlayerBar, { type BarControl } from "./PlayerBar.svelte";
import ProgressBar from "./ProgressBar.svelte";
import { playerBar } from "./viewport.svelte";

const track = $derived(musicPlayer.current);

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
  musicPlayer.toggle();
}

const repeatLabel = $derived(
  musicPlayer.repeat === "off"
    ? "Repeat off, tap to change"
    : musicPlayer.repeat === "all"
      ? "Repeat all, tap to change"
      : "Repeat one, tap to change",
);
const liked = $derived(track ? likes.has(track.id) : false);
const controls = $derived<BarControl[]>([
  {
    id: "like",
    icon: liked ? "heart-filled" : "heart",
    label: liked ? "Remove from Liked Songs" : "Like",
    run: () => track && void likes.toggle(track.id),
    pressed: liked,
    disabled: !likes.canEdit,
    hint: LIKES_OFFLINE_HINT,
    keep: true,
  },
  {
    id: "shuffle",
    icon: "shuffle",
    label: musicPlayer.shuffle ? "Shuffle on, tap to turn off" : "Shuffle off, tap to turn on",
    run: () => musicPlayer.toggleShuffle(),
    pressed: musicPlayer.shuffle,
  },
  {
    id: "prev",
    icon: "skip-prev",
    label: "Previous track",
    run: () => void musicPlayer.previous(),
  },
  {
    id: "play",
    icon: musicPlayer.playing ? "pause-fill" : "play",
    label: musicPlayer.playing ? "Pause" : "Play",
    busy: musicPlayer.busy,
    run: () => musicPlayer.toggle(),
    primary: true,
  },
  {
    id: "next",
    icon: "skip-next",
    label: "Next track",
    run: () => void musicPlayer.next(),
    keep: true,
  },
  {
    id: "repeat",
    icon: musicPlayer.repeat === "one" ? "repeat-one" : "repeat",
    label: repeatLabel,
    run: () => musicPlayer.cycleRepeat(),
    pressed: musicPlayer.repeat !== "off",
  },
]);
</script>

{#if track && playerBar.on}
  <PlayerBar
    coverId={track.albumId}
    coverTitle={track.albumTitle}
    coverHash={track.coverHash}
    title={track.title}
    subtitle={artistsLine(track.artists)}
    pct={musicPlayer.percent}
    {controls}
    time="{formatTrackTime(musicPlayer.positionMs)} / {formatTrackTime(musicPlayer.durationMs)}"
    onopen={open}
  />
{:else if track}
  <div
    class="mini"
    role="button"
    tabindex="0"
    aria-label="Open player: {track.title}"
    onclick={open}
    {onkeydown}
  >
    <span class="thumb">
      <Cover id={track.albumId} title={track.albumTitle} coverHash={track.coverHash} radius={4} fontSize={9} />
    </span>
    <span class="text">
      <span class="t">{track.title}</span>
      <span class="s">{artistsLine(track.artists)}</span>
    </span>
    <button
      class="play like"
      class:on={liked}
      aria-pressed={liked}
      aria-label={liked ? "Remove from Liked Songs" : "Like"}
      title={likes.canEdit ? undefined : LIKES_OFFLINE_HINT}
      disabled={!likes.canEdit}
      onclick={(e) => {
        e.stopPropagation();
        void likes.toggle(track.id);
      }}
    >
      <Icon name={liked ? "heart-filled" : "heart"} size={22} />
    </button>
    <button class="play" class:waiting={musicPlayer.busy} aria-busy={musicPlayer.busy} aria-label={musicPlayer.playing ? "Pause" : "Play"} onclick={toggle}>
      <Icon name={musicPlayer.playing ? "pause-fill" : "play"} size={24} />
    </button>
    <span class="bar"><ProgressBar pct={musicPlayer.percent} height={2} track="rgba(255,255,255,0.15)" color="var(--text)" /></span>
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
  .play {
    width: 48px;
    height: 48px;
    display: flex;
    align-items: center;
    justify-content: center;
    flex: none;
  }
  .like {
    color: var(--player-text);
  }
  .like.on {
    color: var(--accent-text);
  }
  .like:disabled {
    opacity: 0.45;
  }
  .bar {
    position: absolute;
    left: 8px;
    right: 8px;
    bottom: 0;
  }
</style>
