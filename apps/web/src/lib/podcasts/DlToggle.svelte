<script lang="ts">
import type { EpisodeSummary } from "@soundbucket/api";
import { session } from "$lib/auth/session.svelte";
import { episodeDownloads } from "$lib/offline/episode-downloads.svelte";
import Icon from "$lib/ui/Icon.svelte";
import { toggleDownload } from "./actions";

let { ep, confirmRemove }: { ep: EpisodeSummary; confirmRemove?: () => boolean } = $props();

const state = $derived(episodeDownloads.stateOf(ep.id));
const pct = $derived(episodeDownloads.progressOf(ep.id).pct);
const unsupported = $derived(episodeDownloads.recordOf(ep.id)?.note === "unsupported_audio_codec");
const offline = $derived(session.offline);

const label = $derived(
  state === "complete"
    ? "Remove download"
    : state === "preparing"
      ? "Preparing audio. Tap to cancel."
      : state === "queued"
        ? "Download queued. Tap to cancel."
        : state === "downloading"
          ? `Downloading ${pct}%. Tap to cancel.`
          : state === "error"
            ? unsupported
              ? "Audio can't be extracted. Stream it instead."
              : "Download failed. Tap to retry."
            : "Download episode",
);
const disabled = $derived(
  (offline && (state === "none" || state === "error")) || (state === "error" && unsupported),
);
</script>

{#if ep.canDownload}
  <button
    class="dl"
    class:on={state === "complete"}
    class:err={state === "error"}
    aria-label={label}
    {disabled}
    onclick={(e) => {
      e.stopPropagation();
      void toggleDownload(ep, { confirmRemove });
    }}
  >
    {#if state === "complete"}
      <Icon name="check-circle" size={18} />
    {:else if state === "downloading"}
      <svg class="ring" viewBox="0 0 24 24" width="22" height="22" aria-hidden="true">
        <circle cx="12" cy="12" r="9" fill="none" stroke="var(--border)" stroke-width="2.5" />
        <circle cx="12" cy="12" r="9" fill="none" stroke="var(--accent)" stroke-width="2.5" stroke-dasharray="56.5" stroke-dashoffset={56.5 - (56.5 * pct) / 100} transform="rotate(-90 12 12)" />
      </svg>
    {:else if state === "preparing" || state === "queued"}
      <span class="spin" aria-hidden="true"></span>
    {:else if state === "error"}
      <Icon name="alert" size={18} />
    {:else}
      <Icon name="download" size={18} />
    {/if}
  </button>
{/if}

<style>
  .dl {
    width: 44px;
    height: 44px;
    flex: none;
    display: flex;
    align-items: center;
    justify-content: center;
    color: var(--muted);
  }
  .dl.on {
    color: var(--accent-text);
  }
  .dl.err {
    color: var(--danger-text);
  }
  .dl:disabled {
    opacity: 0.45;
  }
  .spin {
    width: 18px;
    height: 18px;
    border-radius: 50%;
    border: 2px solid var(--border);
    border-top-color: var(--accent);
    animation: spin 0.9s linear infinite;
  }
  @keyframes spin {
    to {
      transform: rotate(360deg);
    }
  }
</style>
