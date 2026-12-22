<script lang="ts">
import type { EpisodeDetail, EpisodeSummary } from "@soundbucket/api";
import { ApiError, api } from "$lib/api/client";
import { session } from "$lib/auth/session.svelte";
import { episodeDownloads } from "$lib/offline/episode-downloads.svelte";
import { player } from "$lib/player/engine.svelte";
import { watchAvailability } from "$lib/player/watch";
import { sharesStore } from "$lib/shares/store.svelte";
import { episodeShareTarget } from "$lib/shares/targets";
import Sheet from "$lib/ui/Sheet.svelte";
import { toast } from "$lib/ui/toast.svelte";
import {
  effectiveProgress,
  isEpisodePlayed,
  playEpisode,
  setPlayed,
  toggleDownload,
} from "./actions";
import { episodeMeta, READ_ONLY_TEXT } from "./format";

let {
  ep,
  onclose,
  canManage = false,
  preserveAllowed = true,
  where = "server",
  onchanged,
  onremovehome,
  onplayedchange,
}: {
  ep: EpisodeSummary | null;
  onclose: () => void;
  canManage?: boolean;
  preserveAllowed?: boolean;
  where?: "server" | "drive";
  onchanged?: (d: EpisodeDetail) => void;
  /** Home only: shows "Remove from Home" (hide without marking played). */
  onremovehome?: (ep: EpisodeSummary) => void;
  /** Called after Mark as played/unplayed has been written. */
  onplayedchange?: (ep: EpisodeSummary, played: boolean) => void;
} = $props();

let detail = $state<EpisodeDetail | null>(null);
let pinBusy = $state(false);

$effect(() => {
  const id = ep?.id;
  detail = null;
  if (!id) return;
  let live = true;
  api
    .episode(id)
    .then((d) => {
      if (live) detail = d;
    })
    .catch(() => {});
  return () => {
    live = false;
  };
});

const current = $derived<EpisodeDetail | EpisodeSummary | null>(detail ?? ep);
const view = $derived(current ? { ...current, progress: effectiveProgress(current) } : null);
const played = $derived(current ? isEpisodePlayed(current) : false);
const dlState = $derived(current ? episodeDownloads.stateOf(current.id) : "none");
const rec = $derived(current ? episodeDownloads.recordOf(current.id) : undefined);
const watch = $derived(
  current
    ? watchAvailability({
        mediaKind: current.mediaKind,
        online: !session.offline,
        hasWatchSource: true,
        downloaded: dlState === "complete",
        downloadedAudioOnly: rec?.audioOnly ?? true,
      })
    : { shown: false, enabled: false, reason: null },
);
const pinned = $derived(detail?.pinned ?? ep?.pinned ?? false);

async function pin() {
  if (!current || pinBusy) return;
  pinBusy = true;
  try {
    const d = await api.pinEpisode(current.id, !pinned);
    detail = d;
    onchanged?.(d);
  } catch (e) {
    toast.show(
      e instanceof ApiError && e.code === "bucket_read_only"
        ? READ_ONLY_TEXT
        : e instanceof ApiError && e.isNetwork
          ? "You're offline"
          : "Couldn't change that. Try again.",
    );
  } finally {
    pinBusy = false;
  }
}

async function markPlayed(next: boolean) {
  if (!current || !ep) return;
  const target = ep;
  await setPlayed(current, next);
  onplayedchange?.(target, next);
}
function removeHome() {
  if (!ep) return;
  const target = ep;
  onclose();
  onremovehome?.(target);
}

async function playIt() {
  if (!current) return;
  onclose();
  await playEpisode(current);
}
function shareIt() {
  if (!current) return;
  const target = episodeShareTarget(current);
  onclose();
  sharesStore.open(target);
}
async function watchIt() {
  if (!current) return;
  onclose();
  await playEpisode(current);
  await player.startWatch();
}
</script>

<Sheet open={!!ep} title={current?.title ?? "Episode"} {onclose}>
  {#if current && view}
    <p class="meta">{episodeMeta({ ...current, progress: view.progress }, { withShow: true })}</p>
    <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
    <div class="desc" tabindex="0" role="region" aria-label="Description">
      {#if detail}
        {detail.description ?? "No description."}
      {:else}
        <span class="dim">Loading…</span>
      {/if}
    </div>
    <div class="actions">
      <button class="btn-primary" onclick={() => void playIt()}>Play</button>
      {#if watch.shown}
        <button class="btn-secondary" disabled={!watch.enabled} onclick={() => void watchIt()}>Watch</button>
        {#if watch.reason}<p class="why">{watch.reason}</p>{/if}
      {/if}
      {#if current.canDownload}
        <button
          class="btn-secondary"
          disabled={session.offline && dlState === "none"}
          onclick={() => void toggleDownload(current, {})}
        >
          {dlState === "complete" ? "Remove download" : dlState === "none" || dlState === "error" ? "Download" : "Cancel download"}
        </button>
      {/if}
      <button class="btn-secondary" onclick={() => void markPlayed(!played)}>
        {played ? "Mark as unplayed" : "Mark as played"}
      </button>
      {#if sharesStore.enabled}
        <button class="btn-secondary" disabled={session.offline} onclick={shareIt}>Share a clip</button>
        {#if session.offline}<p class="why">Sharing needs a connection.</p>{/if}
      {/if}
      {#if onremovehome}
        <button class="btn-secondary" disabled={session.offline} onclick={removeHome}>Remove from Home</button>
        {#if session.offline}<p class="why">You're offline.</p>{/if}
      {/if}
      {#if canManage}
        <button class="btn-secondary" disabled={pinBusy || (!preserveAllowed && !pinned)} onclick={() => void pin()}>
          {pinned ? (where === "drive" ? "Stop keeping in Drive" : "Stop keeping on server") : where === "drive" ? "Keep in my Drive" : "Keep on server"}
        </button>
        <p class="why">{preserveAllowed ? (where === "drive" ? "Pinned episodes are saved to your Google Drive." : "Pinned episodes are copied to the server's storage.") : where === "drive" ? "Google Drive can't be written to right now." : READ_ONLY_TEXT}</p>
      {/if}
    </div>
  {/if}
</Sheet>

<style>
  .meta {
    font-size: 12px;
    color: var(--muted);
  }
  .desc {
    margin-top: 12px;
    max-height: 28dvh;
    overflow-y: auto;
    font-size: 14px;
    line-height: 1.5;
    color: var(--text-2);
    white-space: pre-line;
  }
  .dim {
    color: var(--muted);
  }
  .actions {
    margin-top: 16px;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .actions button:disabled {
    opacity: 0.5;
  }
  .why {
    font-size: 12px;
    color: var(--muted);
    margin: -2px 2px 4px;
  }
</style>
