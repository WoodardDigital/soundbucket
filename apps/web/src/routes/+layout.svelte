<script lang="ts">
import { onMount, untrack } from "svelte";
import { afterNavigate, beforeNavigate, goto } from "$app/navigation";
import { page } from "$app/state";
import "../app.css";
import { hasChrome } from "$lib/auth/guards";
import { installApiHooks, session } from "$lib/auth/session.svelte";
import { reportClientError, shouldIgnoreWindowError } from "$lib/client-errors";
import { installPrompt } from "$lib/install.svelte";
import { runAutoNow } from "$lib/offline/auto-run";
import { schedulePinnedCoverReconcile } from "$lib/offline/covers";
import { downloads } from "$lib/offline/downloads.svelte";
import { episodeDownloads } from "$lib/offline/episode-downloads.svelte";
import { musicDownloads } from "$lib/offline/music-downloads.svelte";
import { player } from "$lib/player/engine.svelte";
import { playerMode } from "$lib/player/mode.svelte";
import { musicPlayer } from "$lib/player/music-engine.svelte";
import { progressStore } from "$lib/progress.svelte";
import { sharesStore } from "$lib/shares/store.svelte";
import { swUpdate } from "$lib/sw-update.svelte";
import { bookmarkStore, syncRuntime } from "$lib/sync-runtime.svelte";
import { startTheme, theme } from "$lib/theme.svelte";
import Drawer from "$lib/ui/Drawer.svelte";
import EpisodeMiniPlayer from "$lib/ui/EpisodeMiniPlayer.svelte";
import { Lazy, whenIdle } from "$lib/ui/lazy.svelte";
import MiniPlayer from "$lib/ui/MiniPlayer.svelte";
import MusicMiniPlayer from "$lib/ui/MusicMiniPlayer.svelte";
import SideNav from "$lib/ui/SideNav.svelte";
import { entryKey, ScrollMemory } from "$lib/ui/scroll-memory";
import TabBar from "$lib/ui/TabBar.svelte";
import Toast from "$lib/ui/Toast.svelte";
import TopBar from "$lib/ui/TopBar.svelte";
import { toast } from "$lib/ui/toast.svelte";
import { viewport } from "$lib/ui/viewport.svelte";
import { uploadHooks } from "$lib/upload/hooks";

let { children } = $props();

// Full-screen players, the video overlay and the Share sheet are loaded on demand, outside the
// startup bundle. Their chunks are precached (they work offline) and are warmed once the signed-in
// app is idle, so opening one renders at once.
const musicOverlay = new Lazy(() => import("$lib/ui/MusicPlayerOverlay.svelte"));
const bookOverlay = new Lazy(() => import("$lib/ui/PlayerOverlay.svelte"));
const episodeOverlay = new Lazy(() => import("$lib/ui/EpisodePlayerOverlay.svelte"));
const videoOverlay = new Lazy(() => import("$lib/podcasts/VideoOverlay.svelte"));
const shareSheet = new Lazy(() => import("$lib/shares/ShareSheet.svelte"));
const lazies = [musicOverlay, bookOverlay, episodeOverlay, videoOverlay, shareSheet];
const ignore = () => undefined;

const signedIn = $derived(session.status === "signed-in" || session.status === "offline");
const chrome = $derived(hasChrome(page.url.pathname, signedIn));

installApiHooks(() => {
  progressStore.clear();
  bookmarkStore.clear();
  player.unload();
  musicPlayer.unload();
  void goto("/login");
});

// Uncaught errors and unhandled rejections go to the server log (see docs/SETUP.md, Privacy).
onMount(() => {
  const onError = (e: ErrorEvent) => {
    const stack = (e.error as { stack?: unknown } | null)?.stack;
    if (shouldIgnoreWindowError({ filename: e.filename, message: e.message, stack })) return;
    reportClientError("error", e.error ?? e.message);
  };
  const onRejection = (e: PromiseRejectionEvent) => {
    const reason: unknown = e.reason;
    const stack = (reason as { stack?: unknown } | null)?.stack;
    const message = (reason as { message?: unknown } | null)?.message;
    if (
      shouldIgnoreWindowError({
        message: typeof message === "string" ? message : undefined,
        stack,
      })
    ) {
      return;
    }
    reportClientError("unhandledrejection", reason);
  };
  window.addEventListener("error", onError);
  window.addEventListener("unhandledrejection", onRejection);
  return () => {
    window.removeEventListener("error", onError);
    window.removeEventListener("unhandledrejection", onRejection);
  };
});

const musicMode = $derived(playerMode.current === "music" && musicPlayer.current !== null);

let warmed = false;
$effect(() => {
  if (!signedIn || warmed) return;
  warmed = true;
  whenIdle(() => {
    for (const l of lazies) l.load().catch(ignore);
  });
});
// Whatever is needed now loads at once (before the idle warm-up got to it).
$effect(() => {
  if (player.expanded) {
    (musicMode ? musicOverlay : player.item ? bookOverlay : episodeOverlay).load().catch(ignore);
  }
  if (player.watching) videoOverlay.load().catch(ignore);
  if (sharesStore.target) shareSheet.load().catch(ignore);
});

$effect(() => startTheme());
$effect(() => viewport.start());
// Keep the browser's install prompt for the Install page (captured app-wide, once).
$effect(() => installPrompt.start());

const classic = $derived(theme.theme === "classic");
let drawerOpen = $state(false);
// The slide-over only exists below the desktop width.
$effect(() => {
  if (viewport.desktop) drawerOpen = false;
});

// Per-session wiring: downloads for this user, the sync queue, the restored dock.
let wiredFor: string | null = null;
$effect(() => {
  const uid = session.userId;
  if (!signedIn || !uid || wiredFor === uid) return;
  wiredFor = uid;
  void downloads.init(uid);
  void musicDownloads.init(uid);
  void episodeDownloads.init(uid).then(() => runAutoNow(uid));
  // Pin covers of downloads made before the pinned cover cache existed; drop unused ones.
  schedulePinnedCoverReconcile(5000);
  syncRuntime.onWinners = (rows) => player.onSyncWinners(rows);
  if (session.status === "signed-in") {
    syncRuntime.start();
    syncRuntime.resume();
    void musicPlayer.restoreLast().then((restored) => {
      if (!restored) void player.restoreLast();
    });
  }
});
$effect(() => {
  if (session.status === "signed-out") {
    wiredFor = null;
    untrack(() => {
      downloads.reset();
      musicDownloads.reset();
      episodeDownloads.reset();
      sharesStore.reset();
    });
  }
});

// Snippet sharing: whether the server allows it decides if any Share entry point shows. Retried when
// the connection comes back, because a failed read leaves them hidden.
$effect(() => {
  if (session.status === "signed-in" && !session.offline) untrack(() => void sharesStore.load());
});

// Uploads paused by a mid-use 401 continue once the user is signed in again.
$effect(() => {
  if (session.status === "signed-in") untrack(() => uploadHooks.onSignedIn?.());
});

// Update toast.
let announced = false;
$effect(() => {
  if (swUpdate.waiting && !announced) {
    announced = true;
    toast.show("Update available, tap to refresh", {
      ms: 0,
      action: { label: "Refresh", run: () => swUpdate.apply() },
    });
  }
});

// <main> scrolls, not the window, so SvelteKit's scroll restoration never runs: remember each
// history entry's spot, bring it back on back/forward and reload, and start new links at the top.
const scrollMemory = new ScrollMemory(() => document.getElementById("main"));
beforeNavigate(() => scrollMemory.leave());
afterNavigate((nav) => {
  const key = entryKey(history.state, nav.to?.url ?? page.url);
  const restore = nav.type === "popstate" || nav.type === "enter";
  // A page rewriting its own query (search as you type, ?tab=) stays where it is.
  if (!restore && nav.from && nav.from.url.pathname === nav.to?.url.pathname) {
    scrollMemory.rekey(key);
    return;
  }
  scrollMemory.arrive(key, restore);
});

$effect(() => {
  swUpdate.watch();
  const onPop = () => player.onPopState();
  // A reload or the PWA being closed does not navigate: write the spot down when the page hides.
  const onHide = () => scrollMemory.leave();
  const onHidden = () => {
    if (document.visibilityState === "hidden") scrollMemory.leave();
  };
  document.addEventListener("visibilitychange", onHidden);
  window.addEventListener("pagehide", onHide);
  const onOnline = () => {
    session.onlineFlag = true;
    uploadHooks.setOnline?.(true);
  };
  const onOffline = () => {
    session.onlineFlag = false;
    uploadHooks.setOnline?.(false);
  };
  const onVisible = () => {
    if (document.visibilityState === "visible") {
      void downloads.manager.reconcile();
      void musicDownloads.manager.reconcile();
      const uid = session.userId;
      if (uid) {
        void episodeDownloads.sweepFinished().then(() => runAutoNow(uid));
      }
    }
  };
  // The service worker finished a Background Fetch batch: pick up its IndexedDB writes now, so a
  // refused next batch continues in the foreground instead of waiting for the app to reopen.
  const onSwMessage = (e: MessageEvent) => {
    if ((e.data as { type?: string } | null)?.type !== "DOWNLOADS_CHANGED") return;
    void downloads.manager.reconcile();
    void musicDownloads.manager.reconcile();
  };
  navigator.serviceWorker?.addEventListener("message", onSwMessage);
  window.addEventListener("popstate", onPop);
  window.addEventListener("online", onOnline);
  window.addEventListener("offline", onOffline);
  document.addEventListener("visibilitychange", onVisible);
  return () => {
    document.removeEventListener("visibilitychange", onHidden);
    window.removeEventListener("pagehide", onHide);
    navigator.serviceWorker?.removeEventListener("message", onSwMessage);
    window.removeEventListener("popstate", onPop);
    window.removeEventListener("online", onOnline);
    window.removeEventListener("offline", onOffline);
    document.removeEventListener("visibilitychange", onVisible);
  };
});
</script>

<div class="shell" class:gm={classic}>
  {#if chrome && session.offline}
    <div class="offline" role="status">
      {page.url.pathname.startsWith("/music")
        ? "Offline. Showing downloaded music."
        : page.url.pathname.startsWith("/podcasts")
          ? "Offline. Showing downloaded episodes."
          : "Offline. Showing downloaded books."}
    </div>
  {/if}
  {#if chrome && classic}
    <TopBar showMenu={!viewport.desktop} onmenu={() => (drawerOpen = true)} />
  {/if}
  <div class="body">
    {#if chrome && classic}
      <Drawer open={drawerOpen} persistent={viewport.desktop} onclose={() => (drawerOpen = false)} />
    {:else if chrome && viewport.desktop}
      <SideNav />
    {/if}
    <main class="main" class:chrome id="main">
      <div class="col">
        {@render children()}
      </div>
    </main>
  </div>
  {#if chrome}
    <div class="dock" class:flat={classic || viewport.desktop}>
      {#if !player.expanded}
        {#if musicMode}
          <MusicMiniPlayer />
        {:else if player.item}
          <MiniPlayer />
        {:else if player.target}
          <EpisodeMiniPlayer />
        {/if}
      {/if}
      {#if !classic && !viewport.desktop}
        <TabBar />
      {/if}
    </div>
  {/if}
  {#if player.expanded}
    {#if musicMode}
      {#if musicOverlay.component}<musicOverlay.component />{/if}
    {:else if player.item}
      {#if bookOverlay.component}<bookOverlay.component />{/if}
    {:else if player.target}
      {#if episodeOverlay.component}<episodeOverlay.component />{/if}
    {/if}
  {/if}
  {#if player.watching && videoOverlay.component}
    <videoOverlay.component />
  {/if}
  {#if shareSheet.component}
    <shareSheet.component />
  {/if}
  <Toast />
</div>

<style>
  .shell {
    height: 100dvh;
    display: flex;
    flex-direction: column;
    background: var(--bg);
  }
  .body {
    flex: 1;
    min-height: 0;
    display: flex;
  }
  .main {
    flex: 1;
    min-width: 0;
    min-height: 0;
    overflow-y: auto;
    overscroll-behavior: contain;
  }
  /* Phone: today's 720 px column. Tablet and desktop use the width, with 24 to 32 px gutters
     (pages add 16 px of their own). */
  .col {
    width: 100%;
    max-width: var(--col);
    margin: 0 auto;
  }
  @media (min-width: 700px) {
    .col {
      max-width: var(--page-max);
      padding-inline: 8px;
    }
  }
  @media (min-width: 1100px) {
    .col {
      padding-inline: 16px;
    }
  }
  .dock {
    flex: none;
    background: var(--bg);
  }
  .dock.flat {
    padding-bottom: env(safe-area-inset-bottom);
    background: var(--player-bg);
  }
  .offline {
    flex: none;
    background: var(--offline-bg);
    color: var(--offline-text);
    font-size: 13px;
    font-weight: 600;
    text-align: center;
    padding: 8px 16px;
  }
</style>
