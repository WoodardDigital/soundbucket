<script lang="ts">
import { songCount } from "$lib/format";
import type { MusicDetail } from "$lib/offline/music-downloads";
import { musicDownloads } from "$lib/offline/music-downloads.svelte";
import ProgressBar from "$lib/ui/ProgressBar.svelte";
import { toast } from "$lib/ui/toast.svelte";

/**
 * The note line under the actions row: idle copy, progress, "Downloaded to this phone", the
 * playlist's skipped count and the manual "Update download" when the snapshot is stale (3b.6).
 * `fresh` is the live server detail (null when offline or not loaded).
 */
let {
  kind,
  id,
  idle,
  fresh,
}: { kind: "album" | "playlist"; id: string; idle: string; fresh: MusicDetail | null } = $props();

const rec = $derived(musicDownloads.recordOf(kind, id));
const status = $derived(musicDownloads.statusOf(kind, id));
const prog = $derived(musicDownloads.progressOf(kind, id));
const stale = $derived(fresh ? musicDownloads.isStale(kind, fresh) : false);
const skipped = $derived(musicDownloads.skippedCount(kind, id));

async function update(): Promise<void> {
  if (!fresh) return;
  try {
    await musicDownloads.update(kind, fresh);
  } catch {
    toast.show("Couldn't update the download");
  }
}
</script>

<div class="note" aria-live="polite">
  {#if rec?.gone}
    <p class="warn">No longer on the server</p>
  {/if}
  {#if status === "complete"}
    <p>Downloaded to this phone</p>
    {#if stale}
      <p class="stale">
        {kind === "playlist" ? "Playlist changed. Update to match." : "Album changed. Update to match."}
        <button class="link-accent" onclick={update}>Update download</button>
      </p>
    {/if}
  {:else if status === "queued" || status === "downloading" || status === "paused"}
    <p>
      {rec?.note ?? (status === "paused" ? "Paused" : "Downloading")} · {prog.tracksDone} of {prog.tracksTotal}
      songs · {prog.pct}%
    </p>
    <ProgressBar pct={prog.pct} height={3} track="var(--border)" label="Download progress" />
  {:else if status === "error"}
    <p class="warn">{rec?.error ?? "Download failed, tap to retry"}</p>
  {:else}
    <p>{idle}</p>
  {/if}
  {#if skipped > 0}
    <p>{skipped === 1 ? "1 song can't" : `${skipped} songs can't`} be downloaded</p>
  {/if}
</div>

<style>
  .note {
    margin-top: 4px;
    font-size: 12px;
    color: var(--muted);
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  p {
    margin: 0;
  }
  .warn {
    color: var(--danger-text);
  }
  .stale {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px;
  }
  .stale button {
    min-height: 44px;
    font-size: 13px;
  }
</style>
