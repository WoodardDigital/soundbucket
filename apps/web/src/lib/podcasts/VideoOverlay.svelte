<script lang="ts">
import { player } from "$lib/player/engine.svelte";
import Icon from "$lib/ui/Icon.svelte";

/**
 * Full-screen Watch surface (4b.6). The engine owns the `<video>` element and the hand-off; this only
 * mounts it and offers Close, Picture-in-picture and Fullscreen. Back (history) closes it too.
 */
let host = $state<HTMLDivElement | null>(null);
let pipSupported = $state(false);
let fsSupported = $state(false);

$effect(() => {
  const h = host;
  if (!h) return;
  const v = player.videoElement();
  h.appendChild(v);
  pipSupported = typeof v.requestPictureInPicture === "function";
  fsSupported = typeof h.requestFullscreen === "function";
  return () => {
    if (v.parentElement === h) h.removeChild(v);
  };
});

// Back closes the overlay and returns to audio.
$effect(() => {
  try {
    history.pushState({ watch: true }, "");
  } catch {
    // ignore
  }
  const onPop = () => void player.endWatch("back");
  window.addEventListener("popstate", onPop);
  return () => window.removeEventListener("popstate", onPop);
});

function close() {
  void player.endWatch("close");
  if (history.state?.watch) history.back();
}

async function pip() {
  try {
    await player.videoElement().requestPictureInPicture?.();
  } catch {
    // optional
  }
}
async function fullscreen() {
  try {
    await host?.requestFullscreen?.();
  } catch {
    // optional
  }
}
function onkeydown(e: KeyboardEvent) {
  if (e.key === "Escape") {
    e.preventDefault();
    close();
  }
}
</script>

<svelte:window {onkeydown} />

<div class="watch" role="dialog" aria-label="Video" aria-modal="true">
  <div class="bar">
    <button class="b" aria-label="Close video" onclick={close}><Icon name="close" /></button>
    <span class="ttl">{player.target?.title ?? ""}</span>
    {#if pipSupported}
      <button class="b txt" aria-label="Picture-in-picture" onclick={() => void pip()}>PiP</button>
    {/if}
    {#if fsSupported}
      <button class="b txt" aria-label="Fullscreen" onclick={() => void fullscreen()}>Full</button>
    {/if}
  </div>
  <div class="stage" bind:this={host}></div>
</div>

<style>
  .watch {
    position: fixed;
    inset: 0;
    z-index: 70;
    height: 100dvh;
    background: var(--media-bg);
    display: flex;
    flex-direction: column;
    color: var(--text);
  }
  .bar {
    flex: none;
    display: flex;
    align-items: center;
    gap: 4px;
    padding: env(safe-area-inset-top) 8px 0;
  }
  .b {
    min-width: 48px;
    height: 48px;
    display: flex;
    align-items: center;
    justify-content: center;
  }
  .txt {
    font-size: 12px;
    font-weight: 700;
    padding: 0 8px;
  }
  .ttl {
    flex: 1;
    min-width: 0;
    font-size: 13px;
    font-weight: 600;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .stage {
    flex: 1;
    min-height: 0;
    display: flex;
    align-items: center;
    justify-content: center;
  }
  .stage :global(video) {
    width: 100%;
    max-height: 100%;
    background: var(--media-bg);
  }
  /* The stage is always black, so controls stay light even on the light classic scheme. */
  :global(:root[data-theme="classic"]) .watch {
    color: white;
  }
  @media (min-width: 700px) {
    .bar {
      padding-left: 16px;
      padding-right: 16px;
    }
  }
</style>
