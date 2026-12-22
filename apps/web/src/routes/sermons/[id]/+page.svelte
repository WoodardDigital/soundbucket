<script lang="ts">
import type { SermonDetail } from "@soundbucket/api";
import { goto } from "$app/navigation";
import { page } from "$app/state";
import { ApiError, api } from "$lib/api/client";
import { session } from "$lib/auth/session.svelte";
import { coverColors, formatBytes, formatDuration, formatLeft } from "$lib/format";
import { downloads } from "$lib/offline/downloads.svelte";
import { DownloadError } from "$lib/offline/foreground";
import { reportDownloadFailure } from "$lib/offline/report";
import { player } from "$lib/player/engine.svelte";
import { progressStore } from "$lib/progress.svelte";
import {
  applySermonProgress,
  formatPreached,
  itemAsSermon,
  seriesLine,
  sermonAsItem,
} from "$lib/sermons";
import { sharesStore } from "$lib/shares/store.svelte";
import { sermonShareTarget } from "$lib/shares/targets";
import { syncRuntime } from "$lib/sync-runtime.svelte";
import Cover from "$lib/ui/Cover.svelte";
import Icon from "$lib/ui/Icon.svelte";
import ProgressBar from "$lib/ui/ProgressBar.svelte";
import Sheet from "$lib/ui/Sheet.svelte";
import { toast } from "$lib/ui/toast.svelte";

const id = $derived(page.params.id ?? "");

let detail = $state<SermonDetail | null>(null);
let loading = $state(true);
let failure = $state<"offline" | "notfound" | "error" | null>(null);
let confirmRemove = $state(false);
let token = 0;

async function load(sermonId: string): Promise<void> {
  const mine = ++token;
  loading = true;
  failure = null;
  const snapshot = () => {
    const rec = downloads.recordOf(sermonId)?.detail;
    return rec ? itemAsSermon(rec) : null;
  };
  let d: SermonDetail | null = null;
  if (session.offline) {
    d = snapshot();
    if (!d) failure = "offline";
  } else {
    try {
      d = await api.sermon(sermonId);
    } catch (err) {
      if (err instanceof ApiError && err.isNetwork) {
        d = snapshot();
        failure = d ? null : "offline";
      } else if (err instanceof ApiError && err.status === 404) {
        d = snapshot();
        if (d) void downloads.manager.markGone(sermonId);
        else failure = "notfound";
      } else {
        failure = "error";
      }
    }
  }
  if (mine !== token) return;
  detail = d;
  if (d) applySermonProgress([d]);
  loading = false;
}

$effect(() => {
  const sermonId = id;
  if (sermonId) void load(sermonId);
});

// ---- derived view state ---------------------------------------------------------------------
const asItem = $derived(detail ? sermonAsItem(detail) : null);
const isLoaded = $derived(!!detail && player.item?.id === detail.id);
const local = $derived(detail ? progressStore.get(detail.id) : undefined);
const positionMs = $derived(
  isLoaded ? player.positionMs : (local?.positionMs ?? detail?.progress?.positionMs ?? 0),
);
const played = $derived(local?.isFinished ?? detail?.progress?.played ?? false);
const pct = $derived(
  detail
    ? progressStore.percent(
        detail.id,
        detail.progress && {
          positionMs: detail.progress.positionMs,
          durationMs: detail.progress.durationMs,
          isFinished: detail.progress.played,
          updatedAt: detail.progress.updatedAt,
        },
      )
    : 0,
);
const started = $derived(pct > 0 && !played);
const duration = $derived(asItem?.durationMs ?? 0);
const rec = $derived(detail ? downloads.recordOf(detail.id) : undefined);
const dlStatus = $derived(detail ? downloads.statusOf(detail.id) : "none");
const dlProgress = $derived(
  detail ? downloads.progressOf(detail.id) : { bytesDone: 0, bytesTotal: 0, pct: 0 },
);
const totalBytes = $derived(detail ? detail.files.reduce((s, f) => s + f.size, 0) : 0);
const inFlight = $derived(
  dlStatus === "queued" || dlStatus === "downloading" || dlStatus === "paused",
);
const showDownload = $derived(!!detail && (detail.canDownload || dlStatus !== "none"));
const preached = $derived(formatPreached(detail?.preachedOn));
const series = $derived(detail ? seriesLine(detail) : "");
const meta = $derived(
  [preached, duration > 0 ? formatDuration(duration) : ""].filter(Boolean).join(" · "),
);
const summary = $derived(played ? "Played" : started ? `${pct}%` : "Not started");
const left = $derived(started && duration > 0 ? formatLeft(duration - positionMs) : "");
const headBg = $derived(coverColors(detail?.title ?? "").bg);

// ---- actions --------------------------------------------------------------------------------
async function playMain(): Promise<void> {
  if (!detail || !asItem) return;
  try {
    if (isLoaded) {
      if (!player.playing) player.toggle();
    } else {
      await player.load(asItem, { autoplay: true });
    }
    player.openFull();
  } catch {
    toast.show("Can't play. Check your connection.");
  }
}

/** Mark played / unplayed: the server toggle online, the offline-safe progress queue otherwise. */
async function togglePlayed(): Promise<void> {
  if (!detail) return;
  const done = !played;
  if (isLoaded && player.playing) player.pause();
  try {
    try {
      const p = await api.setSermonPlayed(detail.id, done);
      progressStore.apply(detail.id, {
        positionMs: p.positionMs,
        durationMs: p.durationMs,
        isFinished: p.played,
        clientUpdatedAt: p.updatedAt,
      });
    } catch (err) {
      if (!(err instanceof ApiError && err.isNetwork)) throw err;
      await syncRuntime.recordProgress(detail.id, {
        positionMs: done ? duration : 0,
        durationMs: duration,
        isFinished: done,
      });
    }
    toast.show(done ? "Marked as played" : "Marked as unplayed");
  } catch {
    toast.show("Couldn't update. Try again.");
  }
}

async function download(): Promise<void> {
  if (!asItem) return;
  try {
    await downloads.start(asItem);
  } catch (err) {
    reportDownloadFailure(err, "book");
    if (err instanceof DownloadError && err.kind === "quota") toast.show("Not enough space");
    else if (err instanceof DownloadError && err.kind === "unsupported") toast.show(err.message);
    else toast.show("Download failed");
  }
}

async function removeDownload(): Promise<void> {
  confirmRemove = false;
  if (!detail) return;
  try {
    await downloads.remove(detail.id);
  } catch {
    toast.show("Couldn't remove the download");
  }
}

function back(): void {
  if (history.length > 1) history.back();
  else void goto("/sermons");
}
</script>

<svelte:head><title>{detail ? `${detail.title} · SoundBucket` : "Sermon · SoundBucket"}</title></svelte:head>

{#if loading && !detail}
  <p class="state" aria-busy="true">Loading…</p>
{:else if !detail}
  <div class="state">
    <button class="backbtn" aria-label="Back" onclick={back}><Icon name="back" /></button>
    {#if failure === "offline"}
      <h1 class="section-title">You're offline</h1>
      <p>This sermon isn't downloaded, so it can't be shown right now.</p>
    {:else if failure === "notfound"}
      <h1 class="section-title">Sermon not found</h1>
    {:else}
      <h1 class="section-title">Couldn't load this sermon</h1>
      <button class="btn-secondary" onclick={() => load(id)}>Try again</button>
    {/if}
    <button class="btn-secondary" onclick={back}>Go back</button>
  </div>
{:else}
  <article>
    <div
      class="hero"
      style="background: linear-gradient(color-mix(in srgb, {headBg} 55%, var(--bg)), var(--bg))"
    >
      <button class="backbtn" aria-label="Back" onclick={back}><Icon name="back" /></button>
      <div class="art">
        <Cover id={detail.id} title={detail.title} coverHash={detail.coverHash ?? null} size="full" />
      </div>
    </div>

    <div class="body">
      <h1 class="title">{detail.title}</h1>
      {#if detail.preacher}<p class="byline">{detail.preacher.name}</p>{/if}
      {#if series}<p class="meta">{series}</p>{/if}
      {#if meta}<p class="meta">{meta}</p>{/if}

      <div class="prog">
        <div class="proglabels"><span>{summary}</span><span>{left}</span></div>
        {#if started}
          <ProgressBar pct={pct} height={4} track="var(--border)" label="Progress" />
        {/if}
      </div>

      <div class="actions">
        <button class="btn-primary play" onclick={playMain}>
          <Icon name="play" size={22} />
          {isLoaded && player.playing ? "Open player" : started ? "Resume" : "Play"}
        </button>
        <button class="btn-secondary fin" aria-pressed={played} onclick={togglePlayed}>
          <Icon name="check" size={20} />
          {played ? "Mark unplayed" : "Mark played"}
        </button>
        {#if sharesStore.enabled}
          <button class="btn-secondary fin" disabled={session.offline} onclick={() => detail && sharesStore.open(sermonShareTarget(detail))}>
            <Icon name="share" size={20} />
            Share a clip
          </button>
        {/if}
      </div>

      {#if showDownload}
        <div class="dl">
          {#if rec?.gone}
            <p class="note warn">No longer on the server</p>
          {/if}
          {#if dlStatus === "complete"}
            <p class="note"><Icon name="check-circle" size={16} />Downloaded · {formatBytes(rec?.bytesTotal ?? totalBytes)} on this device</p>
            <button class="btn-secondary" onclick={() => (confirmRemove = true)}>Remove download</button>
          {:else if inFlight}
            <div class="dlrow">
              <span class="note" aria-live="polite">
                {dlStatus === "queued" ? "Waiting to download" : dlStatus === "paused" ? "Paused" : "Downloading"}
                {dlProgress.pct}% · {formatBytes(dlProgress.bytesDone)} of {formatBytes(dlProgress.bytesTotal || totalBytes)}
              </span>
              <button class="btn-secondary" onclick={() => downloads.cancel(detail!.id)}>Cancel</button>
            </div>
            <ProgressBar pct={dlProgress.pct} height={4} track="var(--border)" label="Download progress" />
          {:else}
            <button class="btn-secondary" onclick={download}>
              <Icon name="download" size={20} />
              {dlStatus === "error" ? "Retry download" : "Download for offline"}
              {#if totalBytes > 0}<span class="size">· {formatBytes(totalBytes)}</span>{/if}
            </button>
            {#if dlStatus === "error" && rec?.error}<p class="note warn">{rec.error}</p>{/if}
          {/if}
        </div>
      {/if}
    </div>
  </article>

  <Sheet open={confirmRemove} title="Remove download?" onclose={() => (confirmRemove = false)}>
    <p class="confirm">
      "{detail.title}" will be deleted from this device. You can download it again later.
    </p>
    <div class="confirmrow">
      <button class="btn-secondary" onclick={() => (confirmRemove = false)}>Cancel</button>
      <button class="btn-danger" onclick={removeDownload}>Remove</button>
    </div>
  </Sheet>
{/if}

<style>
  .state { padding: 24px 16px; display: flex; flex-direction: column; gap: 12px; align-items: flex-start; color: var(--muted); }
  .hero { padding: 8px 8px 24px; display: flex; flex-direction: column; align-items: center; }
  .backbtn { align-self: flex-start; width: 48px; height: 48px; display: flex; align-items: center; justify-content: center; border-radius: 50%; color: var(--text); }
  .art { width: 220px; max-width: 70%; margin-top: 4px; box-shadow: 0 16px 40px rgba(0, 0, 0, 0.45); border-radius: 6px; }
  .body { padding: 20px 16px 32px; }
  .title { font-family: var(--font-display); font-size: 24px; font-weight: 700; letter-spacing: -0.01em; overflow-wrap: anywhere; }
  .byline { margin-top: 6px; font-size: 14px; color: var(--text-2); }
  .meta { margin-top: 4px; font-size: 13px; color: var(--muted); }
  .prog { margin-top: 18px; }
  .proglabels { display: flex; justify-content: space-between; font-size: 12px; color: var(--muted); margin-bottom: 6px; }
  .actions { margin-top: 18px; display: flex; flex-direction: column; gap: 8px; }
  .fin, .play { gap: 8px; }
  .dl { margin-top: 12px; display: flex; flex-direction: column; gap: 8px; align-items: stretch; }
  .dlrow { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
  .note { font-size: 12px; color: var(--muted); display: flex; align-items: center; gap: 6px; }
  .warn { color: var(--danger-text); }
  .dl .btn-secondary { gap: 8px; }
  .size { color: var(--muted); font-weight: 500; }
  .confirm { color: var(--text-2); font-size: 14px; margin: 8px 0 16px; }
  .confirmrow { display: flex; gap: 12px; justify-content: flex-end; }

  @media (min-width: 700px) {
    .art { width: 260px; }
  }
  @media (min-width: 1100px) {
    article { display: grid; grid-template-columns: 320px minmax(0, 1fr); column-gap: 32px; align-items: start; }
    .art { width: 100%; max-width: 304px; }
    .body { padding-left: 0; }
  }
  :global(:root[data-theme="classic"]) .art { border-radius: var(--radius-card); box-shadow: var(--card-shadow); }
</style>
