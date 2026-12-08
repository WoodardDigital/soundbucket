<script lang="ts">
import type { EpisodeSummary, PodcastCapabilities, PodcastSummary } from "@soundbucket/api";
import { onMount } from "svelte";
import { api } from "$lib/api/client";
import { session } from "$lib/auth/session.svelte";
import InfiniteScroll from "$lib/music/InfiniteScroll.svelte";
import { Paged } from "$lib/music/paged.svelte";
import SelectButton from "$lib/music/SelectButton.svelte";
import { Selection } from "$lib/music/selection.svelte";
import { runAutoNow } from "$lib/offline/auto-run";
import { episodeDownloads } from "$lib/offline/episode-downloads.svelte";
import AddPodcastSheet from "$lib/podcasts/AddPodcastSheet.svelte";
import { setPlayedMany } from "$lib/podcasts/actions";
import EpisodeRow from "$lib/podcasts/EpisodeRow.svelte";
import EpisodeSelectionBar from "$lib/podcasts/EpisodeSelectionBar.svelte";
import { showsFromDownloads } from "$lib/podcasts/format";
import ShowTile from "$lib/podcasts/ShowTile.svelte";
import Icon from "$lib/ui/Icon.svelte";
import { toast } from "$lib/ui/toast.svelte";
import AddYouTubeSheet from "$lib/youtube/AddYouTubeSheet.svelte";
import { youtubeConfig } from "$lib/youtube/config.svelte";

let shows = $state<PodcastSummary[]>([]);
let capabilities = $state<PodcastCapabilities>({
  enabled: true,
  preserve: false,
  preserveReason: null,
  storage: null,
  discovery: false,
});
let loaded = $state(false);
let loadError = $state<string | null>(null);
let addOpen = $state(false);
let addYtOpen = $state(false);

// Anyone with a podcast library may add podcasts (saving episodes depends on their storage).
const canManage = $derived(session.podcastLibraries.length > 0);
const offline = $derived(session.offline);
const followed = $derived(shows.filter((s) => s.followed));
const others = $derived(shows.filter((s) => !s.followed));

const latest = new Paged<EpisodeSummary>(async (offset, signal) => {
  const r = await api.episodes({ followed: true, sort: "newest", limit: 30, offset }, signal);
  return { items: r.episodes, total: r.total };
}, "episodes");

// Offline: only shows and episodes with a downloaded episode, from the stored snapshots.
const offShows = $derived(showsFromDownloads(episodeDownloads.completed));
const offEpisodes = $derived(
  episodeDownloads.completed
    .map((r) => ({
      ...r.snapshot.episode,
      podcastTitle: r.snapshot.showTitle,
      coverHash: r.snapshot.coverHash,
    }))
    .sort((a, b) => b.pubDate - a.pubDate),
);

// A new show's cover is fetched by the server in the background, so re-read the list a few times
// while any show is still without one. A feed with no art simply stops at the cap.
const COVER_RETRY_MS = [3000, 6000, 12000, 24000];
let coverTry = 0;
let coverTimer: ReturnType<typeof setTimeout> | undefined;
let unmounted = false;

function scheduleCoverRetry() {
  clearTimeout(coverTimer);
  coverTimer = undefined;
  if (unmounted || session.offline || coverTry >= COVER_RETRY_MS.length) return;
  if (!shows.some((s) => !s.coverHash)) return;
  const delay = COVER_RETRY_MS[coverTry++] as number;
  coverTimer = setTimeout(() => void loadShows(), delay);
}

/** A user-started reload (first load, a show added, back online) starts the retries over. */
function reloadShows() {
  coverTry = 0;
  void loadShows();
}

async function loadShows() {
  try {
    const r = await api.podcasts({ limit: 200 });
    shows = r.podcasts;
    capabilities = r.capabilities;
    loadError = null;
    const uid = session.userId;
    if (uid) void runAutoNow(uid);
    scheduleCoverRetry();
  } catch {
    loadError = session.offline ? null : "Couldn't load podcasts.";
  } finally {
    loaded = true;
  }
}

onMount(() => {
  if (!session.offline) {
    if (canManage) void youtubeConfig.load();
    reloadShows();
    latest.reset();
  } else loaded = true;
  return () => {
    unmounted = true;
    clearTimeout(coverTimer);
    latest.stop();
  };
});

let wasOffline = session.offline;
$effect(() => {
  const now = session.offline;
  if (wasOffline && !now) {
    reloadShows();
    latest.reset();
  }
  wasOffline = now;
});
const sel = new Selection(200);
const latestIds = $derived(latest.items.map((e) => e.id));
$effect(() => sel.retain(latestIds));
async function markSelected(played: boolean): Promise<void> {
  const eps = sel.pick(latest.items, (e) => e.id);
  sel.exit();
  await setPlayedMany(eps, played);
  toast.show(`Marked ${eps.length} as ${played ? "played" : "unplayed"}`);
}
</script>

<svelte:head><title>Podcasts · SoundBucket</title></svelte:head>

<div class="page">
  <div class="head">
    <h1 class="page-title">Podcasts</h1>
    {#if canManage}
      <div class="adds">
      <button class="add" disabled={offline} title={offline ? "You're offline" : undefined} onclick={() => (addOpen = true)}>
        <Icon name="plus" size={18} />Add podcast
      </button>
      {#if youtubeConfig.enabled}
        <button class="add" disabled={offline} title={offline ? "You're offline" : undefined} onclick={() => (addYtOpen = true)}>
          <Icon name="plus" size={18} />Add YouTube channel or playlist
        </button>
      {/if}
      </div>
    {/if}
  </div>
  {#if offline && canManage}<p class="note">You're offline</p>{/if}
  {#if !canManage}
    {#if session.isAdmin}
      <p class="empty">To add podcasts, first <a href="/library">create a podcast library</a>.</p>
    {:else if !offline}
      <p class="empty">Ask an admin to set up a podcast library.</p>
    {/if}
  {/if}

  {#if offline}
    <h2 class="section-title">Subscriptions</h2>
    {#if offShows.length === 0}
      <p class="empty">No downloaded episodes yet.</p>
    {:else}
      <div class="grid">
        {#each offShows as s (s.id)}
          <ShowTile show={{ id: s.id, title: s.title, coverHash: s.coverHash, unplayedCount: 0, feedStatus: "ok" }} />
        {/each}
      </div>
      <h2 class="section-title lat">Downloaded episodes</h2>
      {#each offEpisodes as e (e.id)}<EpisodeRow ep={e} />{/each}
    {/if}
  {:else}
    <h2 class="section-title">Subscriptions</h2>
    {#if !loaded}
      <p class="empty" aria-busy="true">Loading…</p>
    {:else if loadError}
      <div class="alert" role="alert"><Icon name="alert" size={20} />{loadError}</div>
    {:else if shows.length === 0}
      <p class="empty">
        {canManage
          ? "No podcasts yet. Add one with an RSS link or by searching."
          : "Nothing here yet."}
      </p>
    {:else if followed.length === 0}
      <p class="empty">You're not following anything yet. Pick a show below.</p>
    {:else}
      <div class="grid">
        {#each followed as s (s.id)}<ShowTile show={s} />{/each}
      </div>
    {/if}

    {#if others.length > 0}
      <h2 class="section-title more">More on this server</h2>
      <div class="grid">
        {#each others as s (s.id)}<ShowTile show={s} />{/each}
      </div>
    {/if}

    {#if latest.items.length > 0}
      <div class="lathead">
        <h2 class="section-title lat">Latest episodes</h2>
        <SelectButton {sel} />
      </div>
      <div class="list">
        {#each latest.items as e (e.id)}<EpisodeRow ep={e} {sel} order={latestIds} />{/each}
      </div>
      <EpisodeSelectionBar {sel} ids={latestIds} onplayed={(p) => void markSelected(p)} />
    {/if}
    <InfiniteScroll list={latest} />
  {/if}
</div>

{#if youtubeConfig.enabled}
  <AddYouTubeSheet open={addYtOpen} onclose={() => (addYtOpen = false)} onadded={() => reloadShows()} />
{/if}
<AddPodcastSheet open={addOpen} onclose={() => (addOpen = false)} {capabilities} onadded={() => reloadShows()} />

<style>
  .lathead {
    display: flex;
    align-items: center;
    justify-content: space-between;
  }
  .page {
    padding: 20px 0 16px;
  }
  .head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 0 16px;
  }
  .adds {
    display: flex;
    flex-wrap: wrap;
    justify-content: flex-end;
    gap: 8px;
  }
  .add {
    height: 44px;
    padding: 0 16px 0 12px;
    border-radius: 22px;
    background: var(--accent);
    color: var(--on-accent);
    display: flex;
    align-items: center;
    gap: 6px;
    font-size: 13px;
    font-weight: 700;
  }
  .add:disabled {
    opacity: 0.45;
  }
  .note {
    margin: 6px 16px 0;
    font-size: 12px;
    color: var(--muted);
    text-align: right;
  }
  .section-title {
    margin: 22px 16px 12px;
  }
  .section-title.more,
  .section-title.lat {
    margin-top: 28px;
    margin-bottom: 8px;
  }
  .grid {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 16px 12px;
    padding: 0 16px;
  }
  .list {
    display: flex;
    flex-direction: column;
  }
  @media (min-width: 700px) {
    .grid {
      grid-template-columns: repeat(auto-fill, minmax(176px, 1fr));
      gap: 24px 18px;
    }
  }
  @media (min-width: 1100px) {
    .list {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      column-gap: 16px;
    }
  }
  .empty {
    margin: 8px 16px;
    font-size: 14px;
    color: var(--muted);
  }
  .alert {
    margin: 8px 16px;
  }
</style>
