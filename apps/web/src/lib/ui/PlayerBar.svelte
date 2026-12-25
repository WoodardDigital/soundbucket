<script lang="ts">
import Cover from "./Cover.svelte";
import Icon from "./Icon.svelte";
import ProgressBar from "./ProgressBar.svelte";

/**
 * The full-width player bar (Classic at every width, Modern on the desktop): art and title
 * left, controls centre, time and expand right. Purely presentational: each mini player passes its
 * own engine's state and actions. On a phone only the `keep` controls and the play button show.
 */
export interface BarControl {
  id: string;
  icon: string;
  label: string;
  run: () => void;
  /** The round accent play/pause button. */
  primary?: boolean;
  /** Still shown in the compact phone bar. */
  keep?: boolean;
  /** A toggle: aria-pressed. */
  pressed?: boolean;
  /** Greyed out and inert (the heart while offline). */
  disabled?: boolean;
  /** Tooltip, used to say why a control is disabled. */
  hint?: string;
  /** Waiting for audio (loading or buffering): a ring turns around the button. */
  busy?: boolean;
}

let {
  coverId,
  coverTitle,
  coverHash,
  title,
  subtitle,
  pct,
  controls,
  time,
  downloaded = false,
  onopen,
}: {
  coverId: string;
  coverTitle: string;
  coverHash: string | null;
  title: string;
  subtitle: string;
  pct: number;
  controls: BarControl[];
  time: string;
  downloaded?: boolean;
  onopen: () => void;
} = $props();
</script>

<section class="bar" aria-label="Now playing">
  <div class="line">
    <ProgressBar {pct} height={4} track="var(--border)" color="var(--accent)" />
  </div>
  <div class="row">
    <button class="info" aria-label="Open player: {title}" onclick={onopen}>
      <span class="thumb">
        <Cover id={coverId} title={coverTitle} {coverHash} radius={2} fontSize={9} />
      </span>
      <span class="text">
        <span class="t">{title}</span>
        <span class="s">{subtitle}</span>
      </span>
      {#if downloaded}
        <span class="dl"><Icon name="check-circle" size={18} label="Downloaded" /></span>
      {/if}
    </button>
    <div class="ctrls">
      {#each controls as c (c.id)}
        <button
          class="ctl"
          class:primary={c.primary}
          class:keep={c.keep || c.primary}
          class:on={c.pressed}
          class:waiting={c.busy}
          aria-busy={c.busy}
          aria-label={c.label}
          aria-pressed={c.pressed}
          disabled={c.disabled}
          title={c.disabled ? c.hint : undefined}
          onclick={c.run}
        >
          <Icon name={c.icon} size={c.primary ? 26 : 22} />
        </button>
      {/each}
    </div>
    <div class="right">
      <span class="time">{time}</span>
      <button class="ctl" aria-label="Expand player" onclick={onopen}><Icon name="arrow-up" size={20} /></button>
    </div>
  </div>
</section>

<style>
  .bar {
    background: var(--player-bg);
    color: var(--text);
    box-shadow: 0 -1px 4px rgba(0, 0, 0, 0.15);
    border-top: 1px solid var(--border);
  }
  .line {
    display: block;
    height: 4px;
    background: var(--border);
  }
  .line :global(.bar) {
    display: block;
  }
  .row {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 6px 8px 6px 12px;
    min-height: 60px;
  }
  .info {
    flex: 1 1 0;
    min-width: 0;
    display: flex;
    align-items: center;
    gap: 12px;
    text-align: left;
    min-height: 48px;
  }
  .thumb {
    width: 48px;
    flex: none;
  }
  .text {
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .t {
    font-size: 14px;
    font-weight: 500;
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
  .ctrls {
    display: flex;
    align-items: center;
    gap: 4px;
    flex: none;
  }
  .ctl {
    width: 44px;
    height: 44px;
    border-radius: 50%;
    display: flex;
    align-items: center;
    justify-content: center;
    flex: none;
    color: var(--player-text);
  }
  .ctl:hover {
    background: var(--chip);
  }
  .ctl.on {
    color: var(--accent-text);
  }
  .ctl:disabled {
    opacity: 0.45;
  }
  .ctl.primary {
    color: var(--text);
  }
  .ctl:not(.keep) {
    display: none;
  }
  .right {
    display: none;
  }
  .time {
    font-size: 13px;
    color: var(--player-text);
    white-space: nowrap;
  }

  @media (min-width: 700px) {
    .bar {
      min-height: 76px;
    }
    .row {
      gap: 16px;
      padding: 8px 16px;
      min-height: 72px;
    }
    .info {
      flex: 1 1 260px;
    }
    .thumb {
      width: 60px;
    }
    .t {
      font-size: 15px;
    }
    .s {
      font-size: 13px;
    }
    .ctl:not(.keep) {
      display: flex;
    }
    .ctl.primary {
      width: 56px;
      height: 56px;
      background: var(--fab-bg);
      color: var(--fab-text);
      box-shadow: 0 2px 4px rgba(0, 0, 0, 0.3);
    }
    .ctl.primary:hover {
      background: var(--fab-bg);
    }
    .right {
      flex: 1 1 260px;
      display: flex;
      align-items: center;
      justify-content: flex-end;
      gap: 8px;
    }
    .right .ctl {
      display: flex;
    }
  }
</style>
