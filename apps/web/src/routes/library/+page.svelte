<script lang="ts">
import { untrack } from "svelte";
import { goto } from "$app/navigation";
import { api } from "$lib/api/client";
import { session } from "$lib/auth/session.svelte";
import { formatBytes } from "$lib/format";
import { isStandalone } from "$lib/install-platform";
import { downloads } from "$lib/offline/downloads.svelte";
import { episodeDownloads } from "$lib/offline/episode-downloads.svelte";
import { player } from "$lib/player/engine.svelte";
import { musicPlayer } from "$lib/player/music-engine.svelte";
import { badgeText, requestsStore } from "$lib/requests/store.svelte";
import { sharesStore } from "$lib/shares/store.svelte";
import { forgetSignedOutUser } from "$lib/sign-out";
import Icon from "$lib/ui/Icon.svelte";
import StorageSection from "$lib/ui/StorageSection.svelte";

// The install row is for browser tabs only: an installed app has nothing to install.
const standalone = isStandalone();

const role = $derived.by<"admin" | "library_admin" | "listener">(() => {
  if (session.me?.isAdmin) return "admin";
  if (session.reachableLibraries.some((l) => l.role === "library_admin")) return "library_admin";
  return "listener";
});
const ROLE_LABEL = { admin: "Admin", library_admin: "Library admin", listener: "Listener" };
const ROLE_NOTE = {
  admin: "Admin tools are in the Admin tab.",
  library_admin:
    "Library admins can upload (within their storage allowance) and manage the libraries granted to them.",
  listener: "Listeners can play and download. Ask an admin if you need to add media.",
};
/** Drive entry point: only when Drive is on and this user may connect or already has a connection. */
const driveRow = $derived(
  session.me?.drive?.enabled === true &&
    (session.me.drive.canConnect || session.me.drive.connections > 0),
);
const summary = $derived(
  `${formatBytes(downloads.totalBytes + episodeDownloads.totalBytes)} on this phone`,
);

$effect(() => {
  const id = session.userId;
  if (!session.offline) untrack(() => void requestsStore.loadBadges(id));
});

let signingOut = $state(false);
async function signOut() {
  if (signingOut) return;
  signingOut = true;
  try {
    await api.logout();
  } catch {
    // the session may already be gone; sign out locally regardless
  }
  musicPlayer.unload(); // before session.clear(): it needs the user id to drop the saved session
  session.clear();
  requestsStore.reset();
  sharesStore.reset();
  player.unload();
  downloads.reset();
  await forgetSignedOutUser();
  await goto("/login");
}
</script>

<svelte:head><title>Library · SoundBucket</title></svelte:head>

<div class="wrap">
  <header>
    <h1 class="page-title">Library</h1>
    <span class="role" data-testid="role-label">{ROLE_LABEL[role]}</span>
  </header>

  <nav aria-label="Library" class="list">
    <a href="/library/downloads" class="row">
      <span class="ico"><Icon name="download-circle" /></span>
      <span class="txt"><span class="t">Downloads</span><span class="s">{summary}</span></span>
      <Icon name="chevron" size={18} />
    </a>
    {#if !standalone}
      <a href="/library/install" class="row" data-testid="install-row">
        <span class="ico"><Icon name="device" /></span>
        <span class="txt">
          <span class="t">Install the app</span>
          <span class="s">Add SoundBucket to your home screen</span>
        </span>
        <Icon name="chevron" size={18} />
      </a>
    {/if}
    <a href="/music?tab=playlists" class="row">
      <span class="ico"><Icon name="playlist" /></span>
      <span class="txt"><span class="t">Playlists</span><span class="s">Your playlists</span></span>
      <Icon name="chevron" size={18} />
    </a>
    {#if requestsStore.canRequest}
      <a href="/music/requests" class="row" data-testid="requests-row">
        <span class="ico"><Icon name="album" /></span>
        <span class="txt">
          <span class="t">My requests</span>
          <span class="s">Albums you've asked for</span>
        </span>
        {#if requestsStore.availableCount > 0}
          <span class="badge" aria-label={`${requestsStore.availableCount} ready`}>
            {badgeText(requestsStore.availableCount)}
          </span>
        {/if}
        <Icon name="chevron" size={18} />
      </a>
    {/if}
    {#if sharesStore.enabled}
      <a href="/library/shares" class="row" data-testid="shares-row">
        <span class="ico"><Icon name="share" /></span>
        <span class="txt">
          <span class="t">My shares</span>
          <span class="s">Clips you've shared as links</span>
        </span>
        <Icon name="chevron" size={18} />
      </a>
    {/if}
    {#if requestsStore.canApprove}
      <a href="/admin/requests" class="row" data-testid="approve-row">
        <span class="ico"><Icon name="shield-check" /></span>
        <span class="txt">
          <span class="t">Requests</span>
          <span class="s">Approve and follow album requests</span>
        </span>
        {#if requestsStore.pendingCount > 0}
          <span class="badge" aria-label={`${requestsStore.pendingCount} waiting`}>
            {badgeText(requestsStore.pendingCount, requestsStore.pendingMore)}
          </span>
        {/if}
        <Icon name="chevron" size={18} />
      </a>
    {/if}
    {#if driveRow}
      <a href="/library/drive" class="row" data-testid="drive-row">
        <span class="ico"><Icon name="library" /></span>
        <span class="txt">
          <span class="t">Google Drive</span>
          <span class="s">Add music or audiobooks from your own Drive</span>
        </span>
        <Icon name="chevron" size={18} />
      </a>
    {/if}
    {#if session.uploadRow !== "hidden"}
      <a href="/library/upload" class="row">
        <span class="ico"><Icon name="upload" /></span>
        <span class="txt">
          <span class="t">Upload</span>
          <span class="s">
            {#if session.uploadRow === "off"}
              {session.uploadsOff === "read_only"
                ? "Turned off: storage is read-only"
                : "Turned off: uploads are disabled"}
            {:else}
              {session.isAdmin ? "Add files to any library" : "Add files to your libraries"}
            {/if}
          </span>
        </span>
        <Icon name="chevron" size={18} />
      </a>
    {/if}
    <a href="/library/account" class="row">
      <span class="ico"><Icon name="shield-check" /></span>
      <span class="txt">
        <span class="t">Account &amp; security</span>
        <span class="s">Password, two-factor, signed-in devices</span>
      </span>
      <Icon name="chevron" size={18} />
    </a>
  </nav>
  <p class="note">{ROLE_NOTE[role]}</p>

  <StorageSection />

  <div class="out">
    <button class="btn-secondary signout" onclick={signOut} disabled={signingOut}>
      <Icon name="logout" size={18} /> Sign out
    </button>
  </div>
</div>

<style>
  .wrap { padding: 20px 0 24px; }
  @media (min-width: 700px) {
    .wrap { max-width: var(--col); margin: 0 auto; }
  }
  header { display: flex; align-items: center; justify-content: space-between; padding: 0 16px; }
  .role {
    height: 26px; padding: 0 10px; border-radius: 13px; background: var(--chip);
    color: var(--text-2); font-size: 12px; font-weight: 600; display: flex; align-items: center;
  }
  .list { margin-top: 12px; border-top: 1px solid var(--surface-2); display: flex; flex-direction: column; }
  .row {
    display: flex; align-items: center; gap: 14px; min-height: 64px; padding: 8px 16px;
    border-bottom: 1px solid var(--surface-2); color: var(--muted);
  }
  .ico {
    width: 40px; height: 40px; flex: none; border-radius: 8px; background: var(--surface-2);
    color: var(--accent-text); display: flex; align-items: center; justify-content: center;
  }
  .txt { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
  .t { font-size: 15px; font-weight: 600; color: var(--text); }
  .s { font-size: 12px; color: var(--muted); }
  .badge {
    min-width: 22px; height: 22px; padding: 0 7px; border-radius: 11px; display: inline-flex;
    align-items: center; justify-content: center; background: var(--accent);
    color: var(--on-accent); font-size: 12px; font-weight: 700;
  }
  .note { margin: 16px 16px 0; font-size: 12px; line-height: 1.5; color: var(--muted); }
  .out { margin: 32px 16px 0; }
  .signout { width: 100%; gap: 8px; }
</style>
