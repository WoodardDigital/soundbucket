<script lang="ts">
import type { DriveConnection, DriveLibraryStatus } from "@soundbucket/api";
import { onMount } from "svelte";
import { goto } from "$app/navigation";
import { page } from "$app/state";
import ScanGuardNotice from "$lib/admin/ScanGuardNotice.svelte";
import { api, type LibraryGrant } from "$lib/api/client";
import { session } from "$lib/auth/session.svelte";
import {
  driveOrApiMessage,
  reconnectText,
  uploadReasonAction,
  uploadReasonText,
} from "$lib/drive/messages";
import Icon from "$lib/ui/Icon.svelte";
import Sheet from "$lib/ui/Sheet.svelte";
import StatusChip, { toDriveState } from "$lib/ui/StatusChip.svelte";

const libId = $derived(page.params.id ?? "");
const SCOPE_WORDS: Record<string, string> = {
  write: "Read and upload",
  read: "Read only",
  file: "Only files SoundBucket created",
};

let status = $state<DriveLibraryStatus | null>(null);
let conn = $state<DriveConnection | null>(null);
let grants = $state<LibraryGrant[]>([]);
let loading = $state(true);
let busy = $state(false);
let error = $state<string | null>(null);
let notice = $state("");

let addOpen = $state(false);
let addName = $state("");
let addDownload = $state(true);
let addError = $state<string | null>(null);

let disconnectOpen = $state(false);
let alsoRemove = $state(false);
let deleteOpen = $state(false);

const lib = $derived((session.me?.libraries ?? []).find((l) => l.id === libId));
const isOwner = $derived(lib?.owned !== false);

async function load() {
  loading = true;
  error = null;
  try {
    const [s, conns] = await Promise.all([api.driveLibrary(libId), api.driveConnections()]);
    status = s;
    conn = conns.find((c) => c.libraries.some((l) => l.id === libId)) ?? null;
    if (lib?.owned !== false) {
      grants = (await api.libraryGrants(libId)).grants;
    }
  } catch (err) {
    error = driveOrApiMessage(err);
  } finally {
    loading = false;
  }
}

onMount(load);

/** Re-read the status without the page-wide loading state (the scan notice keeps its message). */
async function refreshStatus() {
  try {
    status = await api.driveLibrary(libId);
  } catch {
    // the page keeps what it had
  }
}

function when(ts: number | null | undefined): string {
  return ts ? new Date(ts).toLocaleString() : "Never";
}

async function rescan(full: boolean) {
  error = null;
  busy = true;
  try {
    const r = await api.scanDriveLibrary(libId, full);
    notice = r.alreadyRunning
      ? "A scan is already running."
      : full
        ? "Full rescan started."
        : "Rescan started.";
  } catch (err) {
    error = driveOrApiMessage(err);
  } finally {
    busy = false;
  }
}

/** Reconnect starts the same authorize flow as the wizard, from a tap. The client-secret cause needs the wizard. */
async function reconnect() {
  if (!conn) return;
  error = null;
  if (status?.statusDetail === "client") {
    await goto(`/library/drive/connect?connection=${encodeURIComponent(conn.id)}`);
    return;
  }
  busy = true;
  try {
    const { authUrl } = await api.driveAuthorize(conn.id);
    window.location.assign(authUrl);
  } catch (err) {
    error = driveOrApiMessage(err);
    busy = false;
  }
}

const sermons = $derived(lib?.kind === "sermon");

/** Switching regroups the files into different items; the server queues a full rescan. */
async function setSermons(on: boolean) {
  error = null;
  busy = true;
  try {
    await api.updateUserLibrary(libId, { kind: on ? "sermon" : "book" });
    await session.refreshMe();
    notice = "Type changed. Rescanning your folder.";
  } catch (err) {
    error = driveOrApiMessage(err);
  } finally {
    busy = false;
  }
}

async function addPerson() {
  addError = null;
  const name = addName.trim();
  if (!name) {
    addError = "Type the exact username of the person.";
    return;
  }
  busy = true;
  try {
    const r = await api.shareLibrary(libId, name, addDownload);
    grants = [...grants.filter((g) => g.userId !== r.grant.userId), r.grant];
    addOpen = false;
    addName = "";
    notice = `${r.grant.username} can listen now.`;
  } catch (err) {
    addError = driveOrApiMessage(err);
  } finally {
    busy = false;
  }
}

async function toggleDownload(g: LibraryGrant) {
  busy = true;
  error = null;
  try {
    const r = await api.shareLibrary(libId, g.username, !g.canDownload);
    grants = grants.map((x) => (x.userId === g.userId ? r.grant : x));
  } catch (err) {
    error = driveOrApiMessage(err);
  } finally {
    busy = false;
  }
}

async function removePerson(g: LibraryGrant) {
  busy = true;
  error = null;
  try {
    await api.unshareLibrary(libId, g.userId);
    grants = grants.filter((x) => x.userId !== g.userId);
    notice = `${g.username} no longer has access.`;
  } catch (err) {
    error = driveOrApiMessage(err);
  } finally {
    busy = false;
  }
}

async function disconnect() {
  if (!conn) return;
  busy = true;
  error = null;
  try {
    const r = await api.driveDisconnect(conn.id);
    if (alsoRemove) {
      for (const l of r.affectedLibraries) {
        await api.deleteDriveLibrary(l.id);
      }
      await session.refreshMe();
      await goto("/library/drive");
      return;
    }
    disconnectOpen = false;
    notice = r.revoked ? "Disconnected. Google was asked to revoke access." : "Disconnected.";
    await load();
  } catch (err) {
    error = driveOrApiMessage(err);
  } finally {
    busy = false;
  }
}

async function deleteLibrary() {
  busy = true;
  error = null;
  try {
    await api.deleteDriveLibrary(libId);
    await session.refreshMe();
    await goto("/library/drive");
  } catch (err) {
    error = driveOrApiMessage(err);
    busy = false;
  }
}

// The API has no failure time; the last successful call is the nearest stand-in for the 7-day hint.
const reconnectNote = $derived(
  status
    ? reconnectText(status.statusDetail ?? null, conn?.connectedAt ?? null, conn?.lastOkAt ?? null)
    : "",
);
const otherLibs = $derived((conn?.libraries.length ?? 1) - 1);
</script>

<svelte:head><title>{lib?.name ?? "Google Drive library"} · SoundBucket</title></svelte:head>

<div class="wrap">
  <header>
    <a href="/library/drive" class="back" aria-label="Back to Google Drive"><Icon name="back" /></a>
    <div class="head">
      <h1 class="page-title">{lib?.name ?? "Library"}</h1>
      <span class="badge">Google Drive</span>
    </div>
  </header>

  <p class="sr-live" aria-live="polite">{notice}</p>
  {#if notice}<p class="note ok">{notice}</p>{/if}
  {#if error}<p class="err" role="alert">{error}</p>{/if}

  {#if loading}
    <p class="note" role="status">Loading…</p>
  {:else if !status}
    <p class="note">This library isn't available.</p>
  {:else}
    {#if status.status === "needs_reconnect" || status.status === "revoked"}
      <section class="panel" role="alert" aria-labelledby="rc-h">
        <h2 id="rc-h" class="h2">Reconnect needed</h2>
        <p>{reconnectNote}</p>
        {#if isOwner}
          <button class="btn-primary big" disabled={busy} onclick={reconnect}>Reconnect</button>
        {:else}
          <p class="sub">The owner needs to reconnect Google Drive.</p>
        {/if}
      </section>
    {/if}

    <section class="card" aria-labelledby="conn-h">
      <h2 id="conn-h" class="h2">Connection</h2>
      <dl class="facts">
        <dt>Account</dt>
        <dd>{status.accountEmail ?? conn?.accountEmail ?? "Not known"}</dd>
        <dt>Folder</dt>
        <dd>{status.rootName ?? "Not known"}</dd>
        <dt>Access</dt>
        <dd>{SCOPE_WORDS[status.scopeLevel] ?? status.scopeLevel}</dd>
        <dt>Status</dt>
        <dd><StatusChip state={toDriveState(status.status)} /></dd>
        <dt>Last sync</dt>
        <dd>{when(status.lastScanAt)}</dd>
        <dt>Last change check</dt>
        <dd>{when(status.lastChangesAt)}</dd>
        <dt>Files indexed</dt>
        <dd>{status.nodes}</dd>
      </dl>
    </section>

    <section class="card" aria-labelledby="scan-h">
      <h2 id="scan-h" class="h2">Scanning</h2>
      <div class="row-btns">
        <button class="btn-secondary big" disabled={busy || status.status !== "connected"} onclick={() => rescan(false)}>Rescan</button>
        <button class="btn-secondary big" disabled={busy || status.status !== "connected"} onclick={() => rescan(true)}>Full rescan</button>
      </div>
      <p class="sub">A rescan looks for changes. A full rescan lists the whole folder again; use it after big changes.</p>
      {#if isOwner}<ScanGuardNotice libraryId={libId} drive onfinished={refreshStatus} />{/if}
    </section>

    {#if isOwner && (lib?.kind === "book" || lib?.kind === "sermon")}
      <section class="card" aria-labelledby="lay-h">
        <h2 id="lay-h" class="h2">Type</h2>
        <label class="switch">
          <input type="checkbox" checked={sermons} disabled={busy} onchange={(e) => setSermons(e.currentTarget.checked)} />
          <span>Sermons</span>
        </label>
        <p class="sub">Each file is its own sermon. Top folders are preachers.</p>
      </section>
    {/if}

    <section class="card" aria-labelledby="up-h">
      <h2 id="up-h" class="h2">Uploads</h2>
      {#if status.writable}
        <p>Available. Uploads save to your Google Drive and use your Google storage.</p>
      {:else}
        <p>{uploadReasonText(status.writeBlockedReason)}</p>
        {#if isOwner && uploadReasonAction(status.writeBlockedReason) === "reconnect"}
          <button class="btn-secondary big" disabled={busy} onclick={reconnect}>Reconnect for uploads</button>
        {:else if uploadReasonAction(status.writeBlockedReason) === "shared_drive"}
          <p class="sub">Put the folder inside a Google Workspace Shared Drive, then share that drive with the service account as Content manager.</p>
        {/if}
      {/if}
    </section>

    {#if isOwner}
      <section class="card" aria-labelledby="share-h">
        <h2 id="share-h" class="h2">Sharing</h2>
        <p class="sub">People you add can listen using your Google Drive. Their listening counts against your Google limits, and they can't see your account or other files. Remove them any time.</p>
        {#if grants.length === 0}
          <p class="sub">Nobody else has access yet.</p>
        {:else}
          <ul class="people">
            {#each grants as g (g.userId)}
              <li class="person">
                <span class="grow">{g.username}</span>
                <label class="switch">
                  <input type="checkbox" checked={g.canDownload} disabled={busy} onchange={() => toggleDownload(g)} />
                  <span>Can download</span>
                </label>
                <button class="btn-secondary small" disabled={busy} onclick={() => removePerson(g)}>
                  Remove {g.username}
                </button>
              </li>
            {/each}
          </ul>
        {/if}
        <button class="btn-secondary big" onclick={() => (addOpen = true)}>Add person</button>
      </section>

      <section class="card danger" aria-labelledby="dz-h">
        <h2 id="dz-h" class="h2">Connection and library</h2>
        {#if conn}
          <button class="btn-secondary big" onclick={() => (disconnectOpen = true)}>Disconnect Google Drive</button>
        {/if}
        <button class="btn-secondary big" onclick={() => (deleteOpen = true)}>Delete library</button>
        <p class="sub">Delete library removes it from SoundBucket. Your Drive files are not deleted.</p>
      </section>
    {:else}
      <p class="note">Shared with you by {lib?.sharedBy ?? "the owner"}. You can listen; the owner manages the connection.</p>
    {/if}
  {/if}
</div>

<Sheet open={addOpen} title="Add person" onclose={() => (addOpen = false)}>
  <form class="form" onsubmit={(e) => { e.preventDefault(); void addPerson(); }}>
    <p class="sub">Type the exact username. SoundBucket doesn't show the list of users.</p>
    <div class="field">
      <label for="add-user">Username</label>
      <input id="add-user" type="text" autocomplete="off" autocapitalize="off" bind:value={addName}
        aria-describedby={addError ? "add-err" : undefined} />
      {#if addError}<span id="add-err" class="err">{addError}</span>{/if}
    </div>
    <label class="switch"><input type="checkbox" bind:checked={addDownload} /> <span>Can download</span></label>
    <button class="btn-primary big" type="submit" disabled={busy}>Add person</button>
  </form>
</Sheet>

<Sheet open={disconnectOpen} title="Disconnect Google Drive?" onclose={() => (disconnectOpen = false)}>
  <div class="form">
    <p>
      Stops SoundBucket's access, asks Google to revoke it and deletes the saved credentials. Your files in Drive are not touched.
      {conn?.libraries.length ?? 0} {(conn?.libraries.length ?? 0) === 1 ? "library" : "libraries"} and {grants.length} {grants.length === 1 ? "person" : "people"} you shared with will stop working.
    </p>
    <label class="switch"><input type="checkbox" bind:checked={alsoRemove} /> <span>Also remove the libraries from SoundBucket{otherLibs > 0 ? ` (${otherLibs + 1} in all)` : ""}</span></label>
    <button class="btn-primary big" disabled={busy} onclick={disconnect}>Disconnect</button>
  </div>
</Sheet>

<Sheet open={deleteOpen} title="Delete this library?" onclose={() => (deleteOpen = false)}>
  <div class="form">
    <p>Removes the library from SoundBucket. Your Drive files are not deleted.</p>
    <button class="btn-primary big" disabled={busy} onclick={deleteLibrary}>Delete library</button>
  </div>
</Sheet>

<style>
  .wrap { padding: 12px 0 32px; max-width: var(--col); margin: 0 auto; }
  header { display: flex; align-items: center; gap: 8px; padding: 0 16px; }
  .back { width: 44px; height: 44px; display: flex; align-items: center; justify-content: center; color: var(--muted); flex: none; }
  .head { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; min-width: 0; }
  .badge { display: inline-block; padding: 2px 8px; border-radius: 4px; background: var(--chip); color: var(--text-2); font-size: 12px; font-weight: 600; }
  .note, .sub { font-size: 13px; line-height: 1.5; color: var(--muted); }
  .note { margin: 12px 16px 0; }
  .note.ok { color: var(--text-2); }
  .err { display: block; margin: 8px 16px 0; color: var(--danger); font-size: 13px; }
  .sr-live { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); }
  .card { margin: 16px; padding: 16px; border-radius: 12px; background: var(--surface-2); display: flex; flex-direction: column; gap: 10px; }
  .card.danger { border: 1px solid var(--border); }
  .panel { margin: 16px; padding: 16px; border-radius: 12px; border-left: 4px solid var(--warn); background: var(--surface-2); }
  .panel p { font-size: 14px; line-height: 1.5; margin-bottom: 8px; }
  .h2 { font-family: var(--font-display); font-size: 17px; font-weight: 700; }
  .facts { display: grid; grid-template-columns: minmax(96px, auto) 1fr; gap: 8px 12px; font-size: 14px; }
  .facts dt { color: var(--muted); }
  .facts dd { margin: 0; overflow-wrap: anywhere; }
  .row-btns { display: flex; gap: 10px; flex-wrap: wrap; }
  .row-btns button { flex: 1 1 140px; }
  .people { list-style: none; padding: 0; margin: 0; display: flex; flex-direction: column; gap: 8px; }
  .person { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; padding: 8px 0; border-bottom: 1px solid var(--border); }
  .grow { flex: 1 1 120px; font-weight: 600; overflow-wrap: anywhere; }
  .switch { display: inline-flex; align-items: center; gap: 8px; min-height: 44px; font-size: 14px; }
  .switch input { width: 22px; height: 22px; }
  .big { width: 100%; min-height: 48px; }
  .small { min-height: 44px; padding: 0 12px; }
  .form { display: flex; flex-direction: column; gap: 12px; padding-bottom: 8px; }
  .form p { font-size: 14px; line-height: 1.5; }
  .field { display: flex; flex-direction: column; gap: 6px; }
  .field label { font-size: 13px; font-weight: 600; color: var(--text-2); }
  .field input { min-height: 44px; padding: 0 12px; border-radius: 8px; background: var(--surface-2); color: var(--text); border: 1px solid var(--border); font-size: 16px; }
  :focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
</style>
