<script lang="ts">
import type { Bookmark, ItemDetail } from "@soundbucket/api";
import { goto } from "$app/navigation";
import { page } from "$app/state";
import { ApiError, api } from "$lib/api/client";
import { session } from "$lib/auth/session.svelte";
import { cacheDetail } from "$lib/books-cache";
import {
  authorsLine,
  coverColors,
  formatBytes,
  formatClock,
  formatDuration,
  formatLeft,
  timeAgo,
} from "$lib/format";
import { canMarkNotStarted, markNotStarted } from "$lib/home/not-started";
import PinToHome from "$lib/home/PinToHome.svelte";
import { downloads } from "$lib/offline/downloads.svelte";
import { DownloadError } from "$lib/offline/foreground";
import { reportDownloadFailure } from "$lib/offline/report";
import { player } from "$lib/player/engine.svelte";
import { chapterIndexAt } from "$lib/player/position";
import { progressStore } from "$lib/progress.svelte";
import { isSermonLibrary } from "$lib/sermons";
import { sharesStore } from "$lib/shares/store.svelte";
import { itemShareTarget } from "$lib/shares/targets";
import { bookmarkStore, syncRuntime } from "$lib/sync-runtime.svelte";
import ChapterList from "$lib/ui/ChapterList.svelte";
import Cover from "$lib/ui/Cover.svelte";
import Icon from "$lib/ui/Icon.svelte";
import ProgressBar from "$lib/ui/ProgressBar.svelte";
import Sheet from "$lib/ui/Sheet.svelte";
import { toast } from "$lib/ui/toast.svelte";

const id = $derived(page.params.id ?? "");

let detail = $state<ItemDetail | null>(null);
let loading = $state(true);
let failure = $state<"offline" | "notfound" | "error" | null>(null);
let tab = $state<"chapters" | "bookmarks">("chapters");
let expanded = $state(false);
let confirmRemove = $state(false);
let confirmReset = $state(false);
let token = 0;

/** A light lookup: the sermon route answers for sermon ids only. */
async function isSermon(itemId: string): Promise<boolean> {
  try {
    await api.sermon(itemId);
    return true;
  } catch {
    return false;
  }
}

async function load(itemId: string): Promise<void> {
  const mine = ++token;
  loading = true;
  failure = null;
  const snapshot = () => downloads.recordOf(itemId)?.detail ?? null;
  let d: ItemDetail | null = null;
  const toSermon = () => {
    // A sermon lives under /sermons, downloaded or not.
    if (mine === token) void goto(`/sermons/${encodeURIComponent(itemId)}`, { replaceState: true });
  };
  if (session.offline) {
    d = snapshot();
    if (d && isSermonLibrary(d.libraryId)) return toSermon();
    if (!d) failure = "offline";
  } else {
    try {
      d = await api.item(itemId);
    } catch (err) {
      if (err instanceof ApiError && err.isNetwork) {
        d = snapshot();
        if (d && isSermonLibrary(d.libraryId)) return toSermon();
        failure = d ? null : "offline";
      } else if (err instanceof ApiError && err.status === 404) {
        // The book route answers 404 for a sermon id: ask the sermon route before trusting a stored copy.
        if (await isSermon(itemId)) return toSermon();
        d = snapshot();
        if (d) void downloads.manager.markGone(itemId);
        else failure = "notfound";
      } else {
        failure = "error";
      }
    }
  }
  if (mine !== token) return;
  if (d) {
    detail = d;
    cacheDetail(d);
    progressStore.applySummaries([d]);
    bookmarkStore.setAll(itemId, d.bookmarks);
  } else {
    detail = null;
  }
  loading = false;
}

$effect(() => {
  const itemId = id;
  if (itemId) void load(itemId);
});

// ---- derived view state ---------------------------------------------------------------------
const isLoaded = $derived(!!detail && player.item?.id === detail.id);
const local = $derived(detail ? progressStore.get(detail.id) : undefined);
const positionMs = $derived(
  isLoaded ? player.positionMs : (local?.positionMs ?? detail?.progress?.positionMs ?? 0),
);
const finished = $derived(local?.isFinished ?? detail?.progress?.isFinished ?? false);
const pct = $derived(detail ? progressStore.percent(detail.id, detail.progress) : 0);
const chapterIdx = $derived(
  detail && detail.chapters.length > 0 ? chapterIndexAt(detail.chapters, positionMs) : -1,
);
const started = $derived(pct > 0 && !finished);
const bookmarks = $derived(detail ? bookmarkStore.for(detail.id) : []);
const rec = $derived(detail ? downloads.recordOf(detail.id) : undefined);
const dlStatus = $derived(detail ? downloads.statusOf(detail.id) : "none");
const dlProgress = $derived(
  detail ? downloads.progressOf(detail.id) : { bytesDone: 0, bytesTotal: 0, pct: 0 },
);
const totalBytes = $derived(detail ? detail.files.reduce((s, f) => s + f.size, 0) : 0);
const gone = $derived(rec?.gone === true);
const inFlight = $derived(
  dlStatus === "queued" || dlStatus === "downloading" || dlStatus === "paused",
);
const showDownload = $derived(!!detail && (detail.canDownload || dlStatus !== "none"));

const byline = $derived(
  detail
    ? [
        authorsLine(detail.authors),
        detail.narrators.length ? `read by ${authorsLine(detail.narrators)}` : "",
      ]
        .filter(Boolean)
        .join(" · ")
    : "",
);
const meta = $derived(
  detail
    ? [
        formatDuration(detail.durationMs),
        detail.chapters.length > 0
          ? `${detail.chapters.length} ${detail.chapters.length === 1 ? "chapter" : "chapters"}`
          : "",
      ]
        .filter(Boolean)
        .join(" · ")
    : "",
);
const seriesLine = $derived(
  detail
    ? detail.series.map((s) => (s.sequence ? `${s.name} #${s.sequence}` : s.name)).join(", ")
    : "",
);
const summary = $derived.by(() => {
  if (!detail) return "";
  if (finished) return "Finished";
  if (!started) return "Not started";
  const parts = [`${pct}%`];
  if (chapterIdx >= 0) parts.push(`Chapter ${chapterIdx + 1}`);
  return parts.join(" · ");
});
const left = $derived(detail && started ? formatLeft(detail.durationMs - positionMs) : "");
const headBg = $derived(coverColors(detail?.title ?? "").bg);

// ---- actions --------------------------------------------------------------------------------
async function playMain(): Promise<void> {
  if (!detail) return;
  try {
    if (isLoaded) {
      if (!player.playing) player.toggle();
    } else {
      await player.load(detail, { autoplay: true });
    }
    player.openFull();
  } catch {
    toast.show("Can't play. Check your connection.");
  }
}

async function playAt(startMs: number): Promise<void> {
  if (!detail) return;
  try {
    if (isLoaded) {
      await player.seekTo(startMs);
      if (!player.playing) await player.play();
    } else {
      await player.load(detail, { autoplay: true, startMs });
    }
  } catch {
    toast.show("Can't play. Check your connection.");
  }
}

/** Finish or un-finish the book through the normal progress queue (works offline too). */
async function toggleFinished(): Promise<void> {
  if (!detail) return;
  const done = !finished;
  if (isLoaded && player.playing) player.pause();
  try {
    await syncRuntime.recordProgress(detail.id, {
      positionMs: done ? detail.durationMs : 0,
      durationMs: detail.durationMs,
      isFinished: done,
    });
    toast.show(done ? "Marked as finished" : "Marked as unfinished");
  } catch {
    toast.show("Couldn't update. Try again.");
  }
}

/** "Mark as not started": clears position and finished flag everywhere (queued like any progress write). */
async function resetProgress(): Promise<void> {
  confirmReset = false;
  if (!detail) return;
  if (isLoaded && player.playing) player.pause();
  try {
    await markNotStarted(detail);
    toast.show("Marked as not started");
  } catch {
    toast.show("Couldn't update. Try again.");
  }
}

async function download(): Promise<void> {
  if (!detail) return;
  try {
    await downloads.start(detail);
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

async function deleteBookmark(b: Bookmark): Promise<void> {
  await syncRuntime.deleteBookmark(b.itemId, b.id);
  toast.show("Bookmark deleted", {
    action: {
      label: "Undo",
      run: () => void syncRuntime.upsertBookmark(b.itemId, b.id, b.positionMs, b.note, b.createdAt),
    },
  });
}

function back(): void {
  if (history.length > 1) history.back();
  else void goto("/books");
}

function bookmarkWhere(b: Bookmark): string {
  const ci =
    detail && detail.chapters.length > 0 ? chapterIndexAt(detail.chapters, b.positionMs) : -1;
  return [ci >= 0 ? `Chapter ${ci + 1}` : "", formatClock(b.positionMs), timeAgo(b.updatedAt)]
    .filter(Boolean)
    .join(" · ");
}

// Tabs with arrow keys.
const TABS = ["chapters", "bookmarks"] as const;
function tabKey(e: KeyboardEvent): void {
  const i = TABS.indexOf(tab);
  let n = i;
  if (e.key === "ArrowRight") n = (i + 1) % TABS.length;
  else if (e.key === "ArrowLeft") n = (i + TABS.length - 1) % TABS.length;
  else if (e.key === "Home") n = 0;
  else if (e.key === "End") n = TABS.length - 1;
  else return;
  e.preventDefault();
  tab = TABS[n] as (typeof TABS)[number];
  document.getElementById(`tab-${tab}`)?.focus();
}
</script>

<svelte:head><title>{detail ? `${detail.title} · SoundBucket` : "Book · SoundBucket"}</title></svelte:head>

{#if loading && !detail}
  <p class="state" aria-busy="true">Loading…</p>
{:else if !detail}
  <div class="state">
    <button class="backbtn" aria-label="Back" onclick={back}><Icon name="back" /></button>
    {#if failure === "offline"}
      <h1 class="section-title">You're offline</h1>
      <p>This book isn't downloaded, so it can't be shown right now.</p>
    {:else if failure === "notfound"}
      <h1 class="section-title">Book not found</h1>
    {:else}
      <h1 class="section-title">Couldn't load this book</h1>
      <button class="btn-secondary" onclick={() => load(id)}>Try again</button>
    {/if}
    <button class="btn-secondary" onclick={back}>Go back</button>
  </div>
{:else}
  <article>
    <div class="lead">
    <div
      class="hero"
      style="background: linear-gradient(color-mix(in srgb, {headBg} 55%, var(--bg)), var(--bg))"
    >
      <button class="backbtn" aria-label="Back" onclick={back}><Icon name="back" /></button>
      <div class="art">
        <Cover id={detail.id} title={detail.title} coverHash={detail.coverHash} size="full" />
      </div>
    </div>

    <div class="body side">
      <h1 class="title">{detail.title}</h1>
      {#if byline}<p class="byline">{byline}</p>{/if}
      <p class="meta">{meta}</p>
      {#if seriesLine}<p class="meta">{seriesLine}</p>{/if}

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
        <button class="btn-secondary fin" aria-pressed={finished} onclick={toggleFinished}>
          <Icon name="check" size={20} />
          {finished ? "Mark as unfinished" : "Mark as finished"}
        </button>
        {#if canMarkNotStarted(detail, local)}
          <button class="btn-secondary fin" onclick={() => (confirmReset = true)}>
            <Icon name="back" size={20} />
            Mark as not started
          </button>
        {/if}
        <PinToHome class="btn-secondary fin" pin={{ type: "book", id: detail.id }} />
        {#if sharesStore.enabled}
          <button class="btn-secondary fin" disabled={session.offline} onclick={() => detail && sharesStore.open(itemShareTarget(detail))}>
            <Icon name="share" size={20} />
            Share a clip
          </button>
        {/if}
      </div>

      {#if showDownload}
        <div class="dl">
          {#if gone}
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
    </div>

    <div class="body main">
      {#if detail.description}
        <div class="desc">
          <p class:clamp={!expanded}>{detail.description}</p>
          {#if detail.description.length > 180}
            <button class="link-accent more" aria-expanded={expanded} onclick={() => (expanded = !expanded)}>
              {expanded ? "Less" : "More"}
            </button>
          {/if}
        </div>
      {/if}

      <div class="tabs" role="tablist" aria-label="Book contents">
        <button
          id="tab-chapters"
          role="tab"
          aria-selected={tab === "chapters"}
          aria-controls="panel-chapters"
          tabindex={tab === "chapters" ? 0 : -1}
          class:on={tab === "chapters"}
          onclick={() => (tab = "chapters")}
          onkeydown={tabKey}>Chapters</button
        >
        <button
          id="tab-bookmarks"
          role="tab"
          aria-selected={tab === "bookmarks"}
          aria-controls="panel-bookmarks"
          tabindex={tab === "bookmarks" ? 0 : -1}
          class:on={tab === "bookmarks"}
          onclick={() => (tab = "bookmarks")}
          onkeydown={tabKey}>Bookmarks{bookmarks.length ? ` (${bookmarks.length})` : ""}</button
        >
      </div>

      {#if tab === "chapters"}
        <div id="panel-chapters" role="tabpanel" aria-labelledby="tab-chapters" tabindex="0">
          <ChapterList chapters={detail.chapters} currentIndex={chapterIdx} onselect={playAt} />
        </div>
      {:else}
        <div id="panel-bookmarks" role="tabpanel" aria-labelledby="tab-bookmarks" tabindex="0">
          {#if bookmarks.length === 0}
            <p class="none">No bookmarks yet. Add one from the player.</p>
          {:else}
            <ul class="bms">
              {#each bookmarks as b (b.id)}
                <li>
                  <button class="bm" onclick={() => playAt(b.positionMs)}>
                    <span class="bmi"><Icon name="bookmark" size={18} /></span>
                    <span class="bmt">
                      <span class="bmn">{b.note || "Bookmark"}</span>
                      <span class="bmw">{bookmarkWhere(b)}</span>
                    </span>
                  </button>
                  <button class="del" aria-label="Delete bookmark" onclick={() => deleteBookmark(b)}>
                    <Icon name="trash" size={18} />
                  </button>
                </li>
              {/each}
            </ul>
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

  <Sheet open={confirmReset} title="Mark as not started?" onclose={() => (confirmReset = false)}>
    <p class="confirm">
      "{detail.title}" goes back to the beginning on all your devices and leaves Continue listening. Your bookmarks are kept.
    </p>
    <div class="confirmrow">
      <button class="btn-secondary" onclick={() => (confirmReset = false)}>Cancel</button>
      <button class="btn-danger" onclick={resetProgress}>Mark as not started</button>
    </div>
  </Sheet>
{/if}

<style>
  .state {
    padding: 24px 16px;
    display: flex;
    flex-direction: column;
    gap: 12px;
    align-items: flex-start;
    color: var(--muted);
  }
  .hero {
    padding: 8px 8px 24px;
    display: flex;
    flex-direction: column;
    align-items: center;
  }
  .backbtn {
    align-self: flex-start;
    width: 48px;
    height: 48px;
    display: flex;
    align-items: center;
    justify-content: center;
    border-radius: 50%;
    color: var(--text);
  }
  .art {
    width: 220px;
    max-width: 70%;
    margin-top: 4px;
    box-shadow: 0 16px 40px rgba(0, 0, 0, 0.45);
    border-radius: 6px;
  }
  .body {
    padding: 20px 16px 32px;
  }
  .title {
    font-family: var(--font-display);
    font-size: 24px;
    font-weight: 700;
    letter-spacing: -0.01em;
  }
  .byline {
    margin-top: 6px;
    font-size: 14px;
    color: var(--text-2);
  }
  .meta {
    margin-top: 4px;
    font-size: 13px;
    color: var(--muted);
  }
  .prog {
    margin-top: 18px;
  }
  .proglabels {
    display: flex;
    justify-content: space-between;
    font-size: 12px;
    color: var(--muted);
    margin-bottom: 6px;
  }
  .actions {
    margin-top: 18px;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .fin {
    gap: 8px;
  }
  .play {
    gap: 8px;
  }
  .dl {
    margin-top: 12px;
    display: flex;
    flex-direction: column;
    gap: 8px;
    align-items: stretch;
  }
  .dlrow {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
  }
  .note {
    font-size: 12px;
    color: var(--muted);
    display: flex;
    align-items: center;
    gap: 6px;
  }
  .warn {
    color: var(--danger-text);
  }
  .dl .btn-secondary {
    gap: 8px;
  }
  .size {
    color: var(--muted);
    font-weight: 500;
  }
  .desc {
    margin-top: 18px;
    font-size: 14px;
    line-height: 1.55;
    color: var(--text-2);
  }
  .clamp {
    display: -webkit-box;
    -webkit-line-clamp: 4;
    line-clamp: 4;
    -webkit-box-orient: vertical;
    overflow: hidden;
  }
  .more {
    min-height: 48px;
    font-size: 14px;
  }
  .tabs {
    display: flex;
    margin-top: 14px;
    border-bottom: 1px solid var(--border);
  }
  .tabs button {
    height: 48px;
    padding: 0 16px 0 0;
    margin-right: 16px;
    font-size: 14px;
    font-weight: 700;
    color: var(--muted);
    border-bottom: 2px solid transparent;
  }
  .tabs button.on {
    color: var(--text);
    border-bottom-color: var(--accent);
  }
  .none {
    color: var(--muted);
    padding: 16px 0;
    font-size: 14px;
  }
  .bms {
    list-style: none;
    margin: 0;
    padding: 0;
  }
  .bms li {
    display: flex;
    align-items: center;
    border-bottom: 1px solid var(--border);
  }
  .bm {
    flex: 1;
    min-width: 0;
    min-height: 56px;
    display: flex;
    align-items: center;
    gap: 12px;
    text-align: left;
  }
  .bmi {
    color: var(--accent-text);
    display: flex;
  }
  .bmt {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
  }
  .bmn {
    font-size: 14px;
    font-weight: 600;
  }
  .bmw {
    font-size: 12px;
    color: var(--muted);
  }
  .del {
    width: 48px;
    height: 48px;
    display: flex;
    align-items: center;
    justify-content: center;
    color: var(--muted);
  }
  .confirm {
    color: var(--text-2);
    font-size: 14px;
    margin: 8px 0 16px;
  }
  .confirmrow {
    display: flex;
    gap: 12px;
    justify-content: flex-end;
  }
  .side {
    padding-bottom: 0;
  }
  .main {
    padding-top: 0;
  }
  .title {
    overflow-wrap: anywhere;
  }

  @media (min-width: 700px) {
    .art {
      width: 260px;
    }
    .desc {
      max-width: 720px;
    }
  }

  /* Desktop: cover + key actions left, description / chapters / bookmarks right. */
  @media (min-width: 1100px) {
    article {
      display: grid;
      grid-template-columns: 320px minmax(0, 1fr);
      column-gap: 32px;
      align-items: start;
    }
    .lead {
      position: sticky;
      top: 16px;
      max-height: calc(100dvh - 32px);
      overflow-y: auto;
    }
    .art {
      width: 100%;
      max-width: 304px;
    }
    .side {
      padding-bottom: 32px;
    }
    .main {
      padding-top: 20px;
      padding-left: 0;
    }
    .main .desc:first-child {
      margin-top: 0;
    }
  }

  :global(:root[data-theme="classic"]) .art {
    border-radius: var(--radius-card);
    box-shadow: var(--card-shadow);
  }
</style>
