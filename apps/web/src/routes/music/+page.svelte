<script lang="ts">
import { untrack } from "svelte";
import { goto } from "$app/navigation";
import { page } from "$app/state";
import { session } from "$lib/auth/session.svelte";
import ArtistsTab from "$lib/music/ArtistsTab.svelte";
import GenresTab from "$lib/music/GenresTab.svelte";
import OverviewTab from "$lib/music/OverviewTab.svelte";
import PlaylistsTab from "$lib/music/PlaylistsTab.svelte";
import { shuffleAll } from "$lib/music/play";
import SongsTab from "$lib/music/SongsTab.svelte";
import { readMusicView, writeMusicView } from "$lib/music/view-state";
import { badgeText, requestsStore } from "$lib/requests/store.svelte";
import { theme } from "$lib/theme.svelte";
import { chrome } from "$lib/ui/chrome.svelte";
import Icon from "$lib/ui/Icon.svelte";

type Tab = "overview" | "playlists" | "artists" | "genres" | "songs";
const TABS: { id: Tab; label: string }[] = [
  { id: "overview", label: "Overview" },
  { id: "playlists", label: "Playlists" },
  { id: "artists", label: "Artists" },
  { id: "genres", label: "Genres" },
  { id: "songs", label: "Songs" },
];

function isTab(v: string | null | undefined): v is Tab {
  return TABS.some((t) => t.id === v);
}

// ?tab= wins over the account's default view. The old Albums tab is the Overview.
const fromUrl = $derived(page.url.searchParams.get("tab"));
const tab = $derived<Tab>(
  fromUrl === "albums"
    ? "overview"
    : isTab(fromUrl)
      ? fromUrl
      : (session.prefs.musicView ?? "overview"),
);

// Classic: the section choice lives in the top bar's second row, as uppercase tabs.
const classic = $derived(theme.theme === "classic");
$effect(() => {
  if (!classic) return;
  chrome.tabsLabel = "Music sections";
  chrome.tabs = TABS.map((t) => ({
    id: t.id,
    label: t.label,
    href: `/music?tab=${t.id}`,
    active: tab === t.id,
  }));
  return () => {
    chrome.tabs = [];
  };
});

function pick(t: Tab): void {
  void goto(`/music?tab=${t}`, { replaceState: true });
}

// The Requests link (and its "ready" badge) shows only when Lidarr is on and this person may ask.
$effect(() => {
  const id = session.userId;
  if (!session.offline) untrack(() => void requestsStore.loadBadges(id));
});

const showFab = $derived(classic && tab === "overview" && !session.offline);

const libs = $derived(session.musicLibraries);
// The library choice outlives the page (sessionStorage), so coming back from an album keeps it.
function initialLibrary(): string | null {
  const stored = readMusicView().library;
  if (stored === null || (stored !== undefined && libs.some((l) => l.id === stored))) return stored;
  return session.defaultLibrary("music");
}
let libraryId = $state<string | null>(initialLibrary());
let libOpen = $state(false);
function chooseLibrary(id: string | null): void {
  libraryId = id;
  libOpen = false;
  writeMusicView({ library: id });
}
const currentLib = $derived(libs.find((l) => l.id === libraryId) ?? null);
const showLibs = $derived(libs.length > 1);
</script>

<svelte:head><title>Music · SoundBucket</title></svelte:head>

<div class="music" class:fab-room={showFab}>
  <header>
    <h1 class="page-title" class:sr-only={classic}>Music</h1>
    <div class="right">
      {#if showLibs}
        <div class="lib">
          <button
            class="libbtn"
            aria-label={`Switch library, current: ${currentLib?.name ?? "All libraries"}`}
            aria-expanded={libOpen}
            aria-haspopup="menu"
            onclick={() => (libOpen = !libOpen)}
          >
            {currentLib?.name ?? "All libraries"}<Icon name="down" size={18} />
          </button>
          {#if libOpen}
            <div class="menu" role="menu" aria-label="Music libraries">
              <button role="menuitem" onclick={() => chooseLibrary(null)}>All libraries</button>
              {#each libs as l (l.id)}
                <button role="menuitem" onclick={() => chooseLibrary(l.id)}>
                  {l.name}{#if l.id === libraryId}<Icon name="check" size={18} />{/if}
                </button>
              {/each}
            </div>
          {/if}
        </div>
      {/if}
      {#if requestsStore.canRequest}
        <a class="reqlink" href="/music/requests">
          Requests
          {#if requestsStore.availableCount > 0}
            <span class="badge" aria-label={`${requestsStore.availableCount} ready`}>
              {badgeText(requestsStore.availableCount)}
            </span>
          {/if}
        </a>
      {/if}
      {#if !classic}
        <a class="searchbtn" href="/search" aria-label="Search music"><Icon name="search" /></a>
      {/if}
    </div>
  </header>

  {#if !classic}
    <div class="seg" role="group" aria-label="Music sections">
      {#each TABS as t (t.id)}
        <button aria-pressed={tab === t.id} class:on={tab === t.id} onclick={() => pick(t.id)}>
          {t.label}
        </button>
      {/each}
    </div>
  {/if}

  {#if tab === "overview"}
    <OverviewTab {libraryId} />
  {:else if tab === "playlists"}
    <PlaylistsTab />
  {:else if tab === "artists"}
    <ArtistsTab {libraryId} />
  {:else if tab === "genres"}
    <GenresTab {libraryId} />
  {:else}
    <SongsTab {libraryId} />
  {/if}

</div>
<!-- After .music, so on a short page the button sits in the room reserved below the content
     instead of on the last row; on a long page it sticks to the bottom of the view. -->
{#if showFab}
  <div class="fabwrap">
    <button class="fab" aria-label="Shuffle all" onclick={() => void shuffleAll(libraryId)}>
      <Icon name="shuffle" size={24} />
    </button>
  </div>
{/if}

<style>
  .music {
    padding: 20px 0 24px;
  }
  /* The floating Shuffle all button (56 px + 16 px margin) must never sit on the last row of
     content: leave room for it below the end of the page. */
  .music.fab-room {
    padding-bottom: 104px;
  }
  header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 0 8px 0 16px;
  }
  .right {
    margin-left: auto;
    display: flex;
    align-items: center;
    gap: 4px;
  }
  .searchbtn {
    width: 48px;
    height: 48px;
    display: flex;
    align-items: center;
    justify-content: center;
  }
  .reqlink {
    min-height: 44px;
    padding: 0 14px;
    border-radius: 22px;
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-size: 13px;
    font-weight: 700;
    color: var(--text-2);
  }
  .badge {
    min-width: 20px;
    height: 20px;
    padding: 0 6px;
    border-radius: 10px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    background: var(--accent);
    color: var(--on-accent);
    font-size: 11px;
  }
  .lib {
    position: relative;
  }
  .libbtn {
    height: 44px;
    padding: 0 8px 0 14px;
    border-radius: 22px;
    background: var(--chip);
    display: flex;
    align-items: center;
    gap: 4px;
    font-size: 13px;
    font-weight: 600;
  }
  .menu {
    position: absolute;
    right: 0;
    top: 48px;
    z-index: 5;
    min-width: 200px;
    background: var(--surface-2);
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 4px 0;
  }
  .menu button {
    width: 100%;
    min-height: 48px;
    padding: 0 14px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    font-size: 14px;
    font-weight: 600;
    text-align: left;
  }
  /* Shuffle all: a round button floating at the bottom right of the scrolling page. */
  .fabwrap {
    position: sticky;
    bottom: 0;
    height: 0;
    z-index: 4;
  }
  .fab {
    position: absolute;
    right: 16px;
    bottom: 16px;
    width: 56px;
    height: 56px;
    border-radius: 50%;
    background: var(--fab-bg);
    color: var(--fab-text);
    display: flex;
    align-items: center;
    justify-content: center;
    box-shadow: 0 3px 8px rgba(0, 0, 0, 0.35);
  }
  .seg {
    margin: 8px 16px 0;
    /* One row; each tab as wide as its label, spare room shared out evenly. */
    display: flex;
    background: var(--chip);
    border-radius: 10px;
    padding: 3px;
    gap: 2px;
  }
  .seg button {
    min-height: 44px;
    flex: 1 0 auto;
    padding: 0 3px;
    border-radius: 8px;
    font-size: 13px;
    white-space: nowrap;
    font-weight: 600;
    color: var(--muted);
  }
  .seg button.on {
    background: var(--border);
    color: var(--text);
  }
  .seg button:focus-visible {
    outline: 2px solid var(--accent);
  }
</style>
