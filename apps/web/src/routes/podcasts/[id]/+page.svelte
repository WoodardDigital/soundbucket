<script lang="ts">
import type { EpisodeSummary, PodcastCapabilities, PodcastDetail } from "@soundbucket/api";
import { onMount } from "svelte";
import { goto } from "$app/navigation";
import { page } from "$app/state";
import { ApiError, api } from "$lib/api/client";
import { session } from "$lib/auth/session.svelte";
import { coverColors, timeAgo } from "$lib/format";
import PinToHome from "$lib/home/PinToHome.svelte";
import InfiniteScroll from "$lib/music/InfiniteScroll.svelte";
import { Paged } from "$lib/music/paged.svelte";
import SelectButton from "$lib/music/SelectButton.svelte";
import { Selection } from "$lib/music/selection.svelte";
import {
  AUTO_SETTINGS,
  type AutoSetting,
  getAutoSetting,
  setAutoSetting,
} from "$lib/offline/auto-download";
import { runAutoNow } from "$lib/offline/auto-run";
import { episodeDownloads } from "$lib/offline/episode-downloads.svelte";
import { setPlayedMany } from "$lib/podcasts/actions";
import EpisodeRow from "$lib/podcasts/EpisodeRow.svelte";
import EpisodeSelectionBar from "$lib/podcasts/EpisodeSelectionBar.svelte";
import EpisodeSheet from "$lib/podcasts/EpisodeSheet.svelte";
import { feedErrorReason, podcastStorageFor, READ_ONLY_TEXT } from "$lib/podcasts/format";
import ModeSheet from "$lib/podcasts/ModeSheet.svelte";
import SkipSettings from "$lib/podcasts/SkipSettings.svelte";
import Cover from "$lib/ui/Cover.svelte";
import Icon from "$lib/ui/Icon.svelte";
import Sheet from "$lib/ui/Sheet.svelte";
import { toast } from "$lib/ui/toast.svelte";
import { failureText, type YoutubeOptions, youtubeOf } from "$lib/youtube/api";
import YouTubeShowOptions from "$lib/youtube/YouTubeShowOptions.svelte";

const id = $derived(page.params.id as string);

let show = $state<PodcastDetail | null>(null);
let capabilities = $state<PodcastCapabilities>({
  enabled: true,
  preserve: false,
  preserveReason: null,
  storage: null,
  discovery: false,
});
const showStorage = $derived(
  podcastStorageFor(
    session.me?.libraries.find((l) => l.id === show?.libraryId),
    capabilities,
  ),
);
let error = $state<string | null>(null);
let more = $state(false);
let sort = $state<"newest" | "oldest">("newest");
let auto = $state<AutoSetting>("off");
let followBusy = $state(false);
let menuOpen = $state(false);
let modeOpen = $state(false);
let skipOpen = $state(false);
let ytOpen = $state(false);
let ytSaved = $state<YoutubeOptions | null>(null);
const yt = $derived(youtubeOf(show));
const ytOptions = $derived(ytSaved ?? yt?.options ?? null);
let removeOpen = $state(false);
let deletePreserved = $state(false);
let removing = $state(false);
let sheetEp = $state<EpisodeSummary | null>(null);
const sel = new Selection(200);
let refreshing = $state(false);

const offline = $derived(session.offline);
const canManage = $derived(show?.canManage ?? false);
// Pinning stays with library admins; the person who added a feed manages the feed only.
const canPin = $derived(
  canManage &&
    (session.isAdmin ||
      session.me?.libraries.some((l) => l.id === show?.libraryId && l.role === "library_admin") ===
        true),
);

const list = new Paged<EpisodeSummary>(async (offset, signal) => {
  const r = await api.podcastEpisodes(id, { sort, limit: 30, offset }, signal);
  return { items: r.episodes, total: r.total };
}, "episodes");

// Offline: the show screen comes from the snapshots of downloaded episodes.
const dlRecs = $derived(
  episodeDownloads.completed.filter((r) => r.snapshot.episode.podcastId === id),
);
const offlineEpisodes = $derived(
  dlRecs
    .map((r) => ({
      ...r.snapshot.episode,
      podcastTitle: r.snapshot.showTitle,
      coverHash: r.snapshot.coverHash,
    }))
    .sort((a, b) => (sort === "newest" ? b.pubDate - a.pubDate : a.pubDate - b.pubDate)),
);
const shownIds = $derived(
  (offline || (!show && dlRecs.length > 0) ? offlineEpisodes : list.items).map((e) => e.id),
);
$effect(() => sel.retain(shownIds));
async function markSelected(played: boolean): Promise<void> {
  const eps = sel.pick(
    offline || (!show && dlRecs.length > 0) ? offlineEpisodes : list.items,
    (e) => e.id,
  );
  sel.exit();
  await setPlayedMany(eps, played);
  toast.show(`Marked ${eps.length} as ${played ? "played" : "unplayed"}`);
}

const title = $derived(show?.title ?? dlRecs[0]?.snapshot.showTitle ?? "Podcast");
const coverHash = $derived(show?.coverHash ?? dlRecs[0]?.snapshot.coverHash ?? null);
const colors = $derived(coverColors(title));

async function load() {
  try {
    show = await api.podcast(id);
    error = null;
    if (show.canManage) {
      api
        .podcasts({ limit: 1 })
        .then((r) => (capabilities = r.capabilities))
        .catch(() => {});
    }
    list.reset();
  } catch (e) {
    if (e instanceof ApiError && !e.isNetwork && e.status === 404)
      error = "This podcast isn't available.";
    else if (!(e instanceof ApiError && e.isNetwork)) error = "Couldn't load this podcast.";
  }
}

onMount(() => {
  const uid = session.userId;
  if (uid) void getAutoSetting(uid, id).then((v) => (auto = v));
  if (!session.offline) void load();
  return () => list.stop();
});

async function toggleFollow() {
  if (!show || followBusy) return;
  if (offline) {
    toast.show("You're offline");
    return;
  }
  const next = !show.followed;
  followBusy = true;
  show.followed = next; // optimistic
  try {
    if (next) await api.followPodcast(id);
    else await api.unfollowPodcast(id);
  } catch {
    if (show) show.followed = !next; // rollback
    toast.show(next ? "Couldn't subscribe. Try again." : "Couldn't unsubscribe. Try again.");
  } finally {
    followBusy = false;
  }
}

async function pickAuto(v: AutoSetting) {
  auto = v;
  const uid = session.userId;
  if (!uid) return;
  await setAutoSetting(uid, id, v);
  if (v !== "off") void runAutoNow(uid);
}

function setSort(s: "newest" | "oldest") {
  if (sort === s) return;
  sort = s;
  if (!offline) list.reset();
}

async function refresh() {
  menuOpen = false;
  if (refreshing) return;
  refreshing = true;
  try {
    await api.refreshPodcast(id);
    toast.show("Refreshing…");
    setTimeout(() => void load(), 4000);
  } catch (e) {
    toast.show(
      e instanceof ApiError && e.isNetwork
        ? "You're offline"
        : e instanceof ApiError && e.status === 429
          ? "Too many tries. Wait a moment."
          : "Couldn't refresh. Try again.",
    );
  } finally {
    refreshing = false;
  }
}

async function copyFeed() {
  menuOpen = false;
  try {
    await navigator.clipboard.writeText(show?.feedUrl ?? "");
    toast.show("Copied");
  } catch {
    toast.show("Couldn't copy");
  }
}

async function remove() {
  if (removing) return;
  removing = true;
  try {
    await api.deletePodcast(id, deletePreserved && showStorage.allowed);
    removeOpen = false;
    toast.show(
      deletePreserved
        ? "Podcast removed"
        : "Podcast removed. Copies kept on the server stay there.",
    );
    await goto("/podcasts");
  } catch (e) {
    toast.show(
      e instanceof ApiError && e.code === "bucket_read_only"
        ? READ_ONLY_TEXT
        : e instanceof ApiError && e.isNetwork
          ? "You're offline"
          : "Couldn't remove that podcast. Try again.",
    );
  } finally {
    removing = false;
  }
}

const modeLabel = $derived(show?.storageMode === "preserve" ? "Saved to storage" : "Stream");
const modeHelp = $derived(
  show?.storageMode === "preserve"
    ? "Copies episodes into the server's storage so they survive the feed removing them."
    : "Keeps nothing in the bucket and plays from the publisher.",
);
</script>

<svelte:head><title>{title} · SoundBucket</title></svelte:head>

<div class="page">
  <div class="lead">
  <div class="hero" style="background: color-mix(in srgb, {colors.bg} 70%, var(--bg))">
    <div class="bar">
      <a class="b" href="/podcasts" aria-label="Back"><Icon name="back" /></a>
      <button class="b" aria-label="More options" onclick={() => (menuOpen = true)}><Icon name="more" size={22} /></button>
    </div>
    <div class="art"><Cover id={id} {title} {coverHash} size="full" radius={6} fontSize={26} /></div>
  </div>

  {#if error}
    <div class="alert pad" role="alert"><Icon name="alert" size={20} />{error}</div>
  {/if}

  <div class="pad">
    <h1>{title}</h1>
    {#if show?.description}
      <p class="desc" class:clamp={!more}>{show.description}</p>
      {#if show.description.length > 160}
        <button class="more" onclick={() => (more = !more)}>{more ? "Less" : "More"}</button>
      {/if}
    {/if}

    {#if show}
      <button
        class="sub"
        class:on={show.followed}
        aria-pressed={show.followed}
        disabled={followBusy}
        onclick={() => void toggleFollow()}
      >
        <Icon name={show.followed ? "check" : "plus"} size={18} />{show.followed ? "Subscribed" : "Subscribe"}
      </button>
    {/if}

    {#if canManage && show}
      <p class="upd">
        {show.lastPolledAt ? `Updated ${timeAgo(show.lastPolledAt)}` : "Not updated yet"}
      </p>
      {#if (show.storageFullCount ?? 0) > 0}
        <p class="upd" role="status">
          Storage full: {show.storageFullCount} {show.storageFullCount === 1 ? "episode" : "episodes"} not saved. They still stream.
        </p>
      {/if}
      {#if (show.consecutiveFailures ?? 0) > 0}
        <div class="alert ban" role="alert">
          <span class="msg">
            Couldn't update since {show.lastPolledAt ? new Date(show.lastPolledAt).toLocaleDateString() : "the last check"}: {feedErrorReason(show.lastError)}
          </span>
          <button class="retry" onclick={() => void refresh()}>Try again</button>
        </div>
      {/if}
    {/if}

    {#if show}
      <div class="card">
        {#if canManage}
          <button class="mode" aria-label="Episodes: {modeLabel}. Tap to change." onclick={() => (modeOpen = true)}>
            <span class="mt"><span class="ml">Episodes: {modeLabel}</span><span class="mh">{modeHelp}</span></span>
            <span class="chg">Change<Icon name="chevron" size={18} /></span>
          </button>
        {:else}
          <div class="mode static">
            <span class="mt"><span class="ml">Episodes: {modeLabel}</span><span class="mh">{modeHelp}</span></span>
          </div>
        {/if}
        <div class="sep"></div>
        {#if canManage && yt && ytOptions}
          <button class="mode" aria-label="YouTube options for this show" onclick={() => (ytOpen = true)}>
            <span class="mt"><span class="ml">YouTube options</span><span class="mh">{ytOptions.skipShorts ? "Skipping Shorts" : "Including Shorts"}{ytOptions.audioOnly ? " · audio only" : " · keeps video"}</span></span>
            <span class="chg">Edit<Icon name="chevron" size={18} /></span>
          </button>
          {#if yt.listError}
            <p class="yterr" role="alert">Couldn't update this show from YouTube: {failureText(yt.listError)}</p>
          {/if}
          <div class="sep"></div>
        {/if}
        {#if !offline}
          <button class="mode" aria-label="Skipping settings for this show" onclick={() => (skipOpen = true)}>
            <span class="mt"><span class="ml">Skipping</span><span class="mh">Sponsors, promos, intros and outros</span></span>
            <span class="chg">Edit<Icon name="chevron" size={18} /></span>
          </button>
          <div class="sep"></div>
        {/if}
        <div class="auto" role="group" aria-label="Auto-download on this phone">
          <span class="ml">Auto-download on this phone</span>
          <div class="seg">
            {#each AUTO_SETTINGS as a (a.value)}
              <button class="sg" class:on={auto === a.value} aria-pressed={auto === a.value} onclick={() => void pickAuto(a.value)}>{a.label}</button>
            {/each}
          </div>
        </div>
      </div>
    {/if}
  </div>
  </div>

  <div class="main">
  <div class="pad">
    <div class="eps-head">
      <h2 class="section-title">Episodes</h2>
      <div class="toggle" role="group" aria-label="Sort episodes">
        <button class:on={sort === "newest"} aria-pressed={sort === "newest"} onclick={() => setSort("newest")}>Newest</button>
        <button class:on={sort === "oldest"} aria-pressed={sort === "oldest"} onclick={() => setSort("oldest")}>Oldest</button>
      </div>
      <SelectButton {sel} />
    </div>
  </div>

  {#if offline || (!show && dlRecs.length > 0)}
    {#if offlineEpisodes.length === 0}
      <p class="empty pad">No downloaded episodes of this show.</p>
    {/if}
    {#each offlineEpisodes as e (e.id)}
      <EpisodeRow ep={e} variant="show" youtube={!!yt} onmore={(x) => (sheetEp = x)} {sel} order={shownIds} />
    {/each}
    <p class="empty pad">You're offline</p>
  {:else}
    {#each list.items as e (e.id)}
      <EpisodeRow ep={e} variant="show" youtube={!!yt} onmore={(x) => (sheetEp = x)} {sel} order={shownIds} />
    {/each}
    {#if show && !list.loading && list.items.length === 0 && !list.error}
      <p class="empty pad">No episodes yet.</p>
    {/if}
    <InfiniteScroll {list} />
  {/if}
  <EpisodeSelectionBar {sel} ids={shownIds} onplayed={(p) => void markSelected(p)} />
  </div>
</div>

<EpisodeSheet
  ep={sheetEp}
  onclose={() => (sheetEp = null)}
  canManage={canPin}
  preserveAllowed={showStorage.allowed}
  where={showStorage.where}
  onchanged={(d) => {
    // the list is raw state: replace it rather than write into it
    const i = list.items.findIndex((x) => x.id === d.id);
    if (i >= 0) list.items = list.items.map((x, j) => (j === i ? d : x));
  }}
/>

{#if show}
  <ModeSheet
    open={modeOpen}
    onclose={() => (modeOpen = false)}
    {show}
    preserveAllowed={showStorage.allowed}
    preserveBlocked={showStorage.blocked}
    where={showStorage.where}
    onsaved={(d) => (show = d)}
  />
{/if}

{#if yt && ytOptions}
  {#key ytOpen}
    <YouTubeShowOptions open={ytOpen} onclose={() => (ytOpen = false)} podcastId={id} current={ytOptions} onsaved={(o) => (ytSaved = o)} />
  {/key}
{/if}

<Sheet open={skipOpen} title="Skipping" onclose={() => (skipOpen = false)}>
  <SkipSettings itemId={id} />
</Sheet>

<Sheet open={menuOpen} title={title} onclose={() => (menuOpen = false)}>
  <div class="menu">
    <PinToHome pin={{ type: "podcast", id }} />
    <button class="btn-secondary" disabled={offline || refreshing} onclick={() => void refresh()}>Refresh now</button>
    {#if canManage}
      <button class="btn-secondary" onclick={() => void copyFeed()}>Copy feed link</button>
    {/if}
    {#if show?.siteUrl}
      <a class="btn-secondary" href={show.siteUrl} target="_blank" rel="noopener noreferrer" onclick={() => (menuOpen = false)}>Open website</a>
    {/if}
    {#if canManage}
      <button class="btn-danger" onclick={() => { menuOpen = false; removeOpen = true; }}>Remove podcast</button>
    {/if}
  </div>
</Sheet>

<Sheet open={removeOpen} title="Remove podcast?" onclose={() => (removeOpen = false)}>
  <p class="rm">
    {title} will be removed for everyone. Episode progress is kept. Any episode copies already kept {showStorage.where === "drive" ? "in your Google Drive" : "on the server"} stay there unless you delete them too.
  </p>
  {#if showStorage.allowed && (show?.preservedCount ?? 0) > 0}
    <label class="chk">
      <input type="checkbox" bind:checked={deletePreserved} />
      <span>{showStorage.where === "drive" ? "Also move the saved copies to the Drive trash" : "Also delete preserved copies from the server"}</span>
    </label>
  {/if}
  <div class="menu">
    <button class="btn-danger" disabled={removing} onclick={() => void remove()}>{removing ? "Removing…" : "Remove podcast"}</button>
    <button class="btn-secondary" onclick={() => (removeOpen = false)}>Cancel</button>
  </div>
</Sheet>

<style>
  .page {
    padding-bottom: 24px;
  }
  .hero {
    padding: 8px 8px 20px;
    display: flex;
    flex-direction: column;
    align-items: center;
  }
  .bar {
    align-self: stretch;
    display: flex;
    justify-content: space-between;
  }
  .b {
    width: 44px;
    height: 44px;
    display: flex;
    align-items: center;
    justify-content: center;
  }
  .art {
    width: 160px;
    height: 160px;
    box-shadow: 0 16px 40px rgba(0, 0, 0, 0.45);
    border-radius: 6px;
  }
  .pad {
    padding: 0 16px;
  }
  h1 {
    margin-top: 18px;
    font-family: var(--font-display);
    font-size: 24px;
    font-weight: 700;
    letter-spacing: -0.01em;
  }
  .desc {
    margin-top: 14px;
    font-size: 14px;
    line-height: 1.55;
    color: var(--text-2);
    white-space: pre-line;
  }
  .desc.clamp {
    display: -webkit-box;
    -webkit-line-clamp: 4;
    line-clamp: 4;
    -webkit-box-orient: vertical;
    overflow: hidden;
  }
  .more {
    min-height: 44px;
    color: var(--accent-text);
    font-size: 13px;
    font-weight: 600;
  }
  .sub {
    margin-top: 8px;
    height: 44px;
    padding: 0 20px;
    border-radius: 22px;
    display: inline-flex;
    align-items: center;
    gap: 8px;
    font-size: 14px;
    font-weight: 700;
    background: var(--accent);
    color: var(--on-accent);
  }
  .sub.on {
    background: none;
    border: 1.5px solid var(--accent);
    color: var(--accent-text);
  }
  .upd {
    margin-top: 10px;
    font-size: 12px;
    color: var(--muted);
  }
  .ban {
    margin-top: 10px;
    justify-content: space-between;
  }
  .retry {
    min-height: 44px;
    padding: 0 8px;
    font-weight: 700;
    text-decoration: underline;
    flex: none;
  }
  .card {
    margin-top: 18px;
    background: var(--surface-2);
    border-radius: 8px;
    overflow: hidden;
  }
  .mode {
    width: 100%;
    min-height: 64px;
    padding: 8px 14px;
    display: flex;
    align-items: center;
    gap: 12px;
    text-align: left;
  }
  .mt {
    flex: 1;
    display: flex;
    flex-direction: column;
    gap: 3px;
  }
  .ml {
    font-size: 14px;
    font-weight: 600;
  }
  .yterr {
    margin: 0;
    padding: 0 16px 10px;
    font-size: 12px;
    font-weight: 600;
    color: var(--danger-text);
  }
  .mh {
    font-size: 12px;
    line-height: 1.4;
    color: var(--muted);
  }
  .chg {
    display: flex;
    align-items: center;
    font-size: 12px;
    font-weight: 600;
    color: var(--accent-text);
  }
  .sep {
    height: 1px;
    background: var(--border);
  }
  .auto {
    padding: 10px 14px 12px;
  }
  .seg {
    margin-top: 8px;
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    background: var(--bg);
    border-radius: 10px;
    padding: 3px;
    gap: 2px;
  }
  .sg {
    height: 44px;
    border-radius: 8px;
    font-size: 13px;
    font-weight: 600;
  }
  .sg.on {
    background: var(--accent);
    color: var(--on-accent);
  }
  .eps-head {
    margin: 24px 0 4px;
    display: flex;
    align-items: center;
    justify-content: space-between;
  }
  .toggle {
    display: flex;
    background: var(--chip);
    border-radius: 22px;
    padding: 2px;
  }
  .toggle button {
    height: 40px;
    padding: 0 14px;
    border-radius: 20px;
    font-size: 12px;
    font-weight: 600;
    color: var(--text-2);
  }
  .toggle button.on {
    background: var(--accent);
    color: var(--on-accent);
  }
  .empty {
    margin-top: 12px;
    font-size: 14px;
    color: var(--muted);
  }
  .alert.pad {
    margin: 12px 16px 0;
  }
  .menu {
    display: flex;
    flex-direction: column;
    gap: 8px;
    margin-top: 8px;
  }
  .menu :global(a.btn-secondary) {
    text-decoration: none;
  }
  .rm {
    font-size: 14px;
    line-height: 1.5;
    color: var(--text-2);
  }
  .chk {
    margin-top: 12px;
    display: flex;
    gap: 12px;
    align-items: center;
    min-height: 44px;
    font-size: 14px;
  }
  .chk input {
    width: 22px;
    height: 22px;
    accent-color: var(--accent);
  }
  h1 {
    overflow-wrap: anywhere;
  }
  .lead,
  .main {
    min-width: 0;
  }

  @media (min-width: 700px) {
    .art {
      width: 200px;
      height: 200px;
    }
  }

  /* Desktop: artwork, description and settings left; episodes right. */
  @media (min-width: 1100px) {
    .page {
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
      width: 240px;
      height: 240px;
    }
  }

  :global(:root[data-theme="classic"]) .art {
    border-radius: var(--radius-card);
    box-shadow: var(--card-shadow);
  }
  :global(:root[data-theme="classic"]) .card {
    border-radius: var(--radius-card);
    box-shadow: var(--card-shadow);
    background: var(--surface);
  }
</style>
