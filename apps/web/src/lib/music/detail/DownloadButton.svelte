<script lang="ts">
import { DownloadError } from "$lib/offline/foreground";
import type { MusicDetail } from "$lib/offline/music-downloads";
import { musicDownloads } from "$lib/offline/music-downloads.svelte";
import { reportDownloadFailure } from "$lib/offline/report";
import Icon from "$lib/ui/Icon.svelte";
import Sheet from "$lib/ui/Sheet.svelte";
import { toast } from "$lib/ui/toast.svelte";

/** The round Download toggle of an album or playlist (mockup Album) plus its remove confirm. */
let {
  kind,
  detail,
  noun,
}: { kind: "album" | "playlist"; detail: MusicDetail; noun: "album" | "playlist" } = $props();

let confirm = $state(false);
const status = $derived(musicDownloads.statusOf(kind, detail.id));
const inFlight = $derived(status === "queued" || status === "downloading" || status === "paused");
const done = $derived(status === "complete");
const label = $derived(
  done
    ? `Remove ${noun} download`
    : inFlight
      ? "Cancel download"
      : status === "error"
        ? `Retry ${noun} download`
        : `Download ${noun}`,
);

async function press(): Promise<void> {
  if (done) {
    confirm = true;
    return;
  }
  if (inFlight) {
    await musicDownloads.cancel(kind, detail.id);
    return;
  }
  try {
    await musicDownloads.start(kind, detail);
  } catch (err) {
    reportDownloadFailure(err, kind);
    toast.show(
      err instanceof DownloadError && err.kind === "quota"
        ? "Not enough space"
        : err instanceof DownloadError && err.kind === "unsupported"
          ? err.message
          : "Download failed",
    );
  }
}

async function remove(): Promise<void> {
  confirm = false;
  try {
    await musicDownloads.remove(kind, detail.id);
  } catch {
    toast.show("Couldn't remove the download");
  }
}
</script>

<button class="dl" class:on={done || inFlight} aria-label={label} onclick={press}>
  {#if done}
    <Icon name="check-circle" />
  {:else if inFlight}
    <Icon name="close" />
  {:else}
    <Icon name="download" />
  {/if}
</button>

<Sheet open={confirm} title="Remove download?" onclose={() => (confirm = false)}>
  <p class="confirm">
    Songs only in this {noun} will be deleted from this phone. You can download it again later.
  </p>
  <div class="row">
    <button class="btn-secondary" onclick={() => (confirm = false)}>Cancel</button>
    <button class="btn-danger" onclick={remove}>Remove</button>
  </div>
</Sheet>

<style>
  .dl {
    width: 48px;
    height: 48px;
    display: flex;
    align-items: center;
    justify-content: center;
    color: var(--text-2);
  }
  .dl.on {
    color: var(--accent-text);
  }
  .confirm {
    color: var(--text-2);
    font-size: 14px;
    margin: 8px 0 16px;
  }
  .row {
    display: flex;
    gap: 12px;
    justify-content: flex-end;
  }
</style>
