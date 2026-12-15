<script lang="ts">
import type { AdminUploadSession } from "@soundbucket/api";
import { onMount } from "svelte";
import { type AdminGrant, type AdminLibrary, type AdminUser, ApiError, api } from "$lib/api/client";
import { timeAgo } from "$lib/format";
import Icon from "$lib/ui/Icon.svelte";
import Sheet from "$lib/ui/Sheet.svelte";
import { compactBytes } from "$lib/upload/format";
import DeleteLibrarySheet from "./DeleteLibrarySheet.svelte";
import { labelledUsername } from "./names";
import ScanGuardNotice from "./ScanGuardNotice.svelte";

type LibStat = { itemCount: number; lastScan?: { at: number; status: string } };

const KIND_LABEL = { book: "Audiobooks", music: "Music", podcast: "Podcasts" };

let loaded = $state(false);
let error = $state<string | null>(null);
let users = $state<AdminUser[]>([]);
let libs = $state<AdminLibrary[]>([]);
let stats = $state<Record<string, LibStat>>({});
let grants = $state<Record<string, AdminGrant[]>>({});

// uploads in progress, abort confirm, library delete confirm
let adminUp = $state<{ readOnly: boolean; uploads: AdminUploadSession[] } | null>(null);
let abortTarget = $state<AdminUploadSession | null>(null);
let delTarget = $state<AdminLibrary | null>(null);
let delWarnings = $state<string[]>([]);

function openDelete(l: AdminLibrary): void {
  delTarget = l;
}

async function deleted(warnings: string[]): Promise<void> {
  delTarget = null;
  delWarnings = warnings;
  await load();
}

let newName = $state("");
let newKind = $state<"book" | "music" | "podcast">("book");
let newPrefix = $state("");
let newSermons = $state(false);
let createWarnings = $state<string[]>([]);
let libError = $state<string | null>(null);
let editId = $state<string | null>(null);
let editName = $state("");
let scanNote = $state<Record<string, string>>({});

function msg(err: unknown, fallback: string): string {
  if (err instanceof ApiError) {
    if (err.isNetwork) return "Can't reach the server.";
    return err.message || fallback;
  }
  return fallback;
}

async function loadStats(): Promise<void> {
  try {
    const r = await api.libraries();
    const next: Record<string, LibStat> = {};
    for (const l of r.libraries) next[l.id] = { itemCount: l.itemCount, lastScan: l.lastScan };
    stats = next;
  } catch {
    // counts are decoration; the list still works without them
  }
}

async function loadUploads(): Promise<void> {
  try {
    const r = await api.adminUploads();
    adminUp = { readOnly: r.readOnly, uploads: r.uploads };
  } catch {
    adminUp = null; // information only; the rest of the section works without it
  }
}

async function load(): Promise<void> {
  error = null;
  try {
    const [u, l] = await Promise.all([api.adminUsers(), api.adminLibraries()]);
    users = u.users;
    libs = l.libraries;
    const g = await Promise.all(l.libraries.map((x) => api.adminGrants(x.id)));
    const map: Record<string, AdminGrant[]> = {};
    l.libraries.forEach((x, n) => {
      map[x.id] = g[n]?.grants ?? [];
    });
    grants = map;
    await loadStats();
  } catch (err) {
    error = msg(err, "Couldn't load the libraries.");
  }
  await loadUploads();
  loaded = true;
}

onMount(() => {
  void load();
});

async function abortUpload(): Promise<void> {
  const t = abortTarget;
  if (!t) return;
  try {
    await api.adminAbortUpload(t.id);
    abortTarget = null;
    await loadUploads();
  } catch (err) {
    abortTarget = null;
    libError = msg(err, "Couldn't abort the upload.");
  }
}

async function createLibrary(e: Event): Promise<void> {
  e.preventDefault();
  libError = null;
  createWarnings = [];
  if (!newName.trim() || !newPrefix.trim()) {
    libError = "Give the library a name and a bucket prefix.";
    return;
  }
  try {
    const r = await api.createLibrary({
      name: newName.trim(),
      kind: newKind,
      prefix: newPrefix.trim(),
      ...(newKind === "book" && newSermons ? { bookLayout: "sermons" as const } : {}),
    });
    createWarnings = r.warnings;
    newName = "";
    newPrefix = "";
    newSermons = false;
    await load();
  } catch (err) {
    libError = msg(err, "Couldn't create the library.");
  }
}

async function saveName(l: AdminLibrary): Promise<void> {
  libError = null;
  try {
    const r = await api.adminUpdateLibrary(l.id, { name: editName.trim() });
    libs = libs.map((x) => (x.id === l.id ? r.library : x));
    editId = null;
  } catch (err) {
    libError = msg(err, "Couldn't rename the library.");
  }
}

/** Switching the layout regroups the files into different books; the server queues a full scan. */
async function setLayout(l: AdminLibrary, sermons: boolean): Promise<void> {
  libError = null;
  try {
    const r = await api.adminUpdateLibrary(l.id, { bookLayout: sermons ? "sermons" : "folders" });
    libs = libs.map((x) => (x.id === l.id ? r.library : x));
    scanNote[l.id] = "Layout changed. Rescanning";
    await loadStats();
  } catch (err) {
    libError = msg(err, "Couldn't change the layout.");
    await load();
  }
}

async function rescan(l: AdminLibrary): Promise<void> {
  libError = null;
  try {
    const r = await api.scanLibrary(l.id);
    scanNote[l.id] = r.alreadyRunning ? "A scan is already running" : "Scan started";
    await loadStats();
  } catch (err) {
    libError = msg(err, "Couldn't start the scan.");
  }
}

function scanText(id: string): string {
  const s = stats[id]?.lastScan;
  if (!s) return "Not scanned yet";
  return `Last scan ${s.status} · ${new Date(s.at).toLocaleString()}`;
}

/** "Label (username)" when an admin gave the account a private name, else the username. */
function who(u: { id: string; username: string }): string {
  return labelledUsername({
    username: u.username,
    adminLabel: users.find((x) => x.id === u.id)?.adminLabel,
  });
}

function memberCount(id: string): number {
  const granted = new Set((grants[id] ?? []).map((g) => g.userId));
  for (const u of users) if (u.isAdmin) granted.add(u.id);
  return granted.size;
}
</script>

{#if !loaded}
  <p class="empty" aria-busy="true">Loading…</p>
{:else if error}
  <div class="pad"><div class="alert" role="alert"><Icon name="alert" size={20} />{error}</div></div>
  <div class="pad"><button class="btn-secondary" onclick={() => load()}>Try again</button></div>
{:else}
  {#if adminUp?.readOnly}
    <div class="pad"><div class="banner" role="status"><Icon name="lock" size={18} />Storage is read-only: uploads and user libraries are off</div></div>
  {/if}
  {#if libError}
    <div class="pad"><div class="alert" role="alert"><Icon name="alert" size={20} />{libError}</div></div>
  {/if}
  {#each delWarnings as w (w)}
    <div class="pad"><p class="note0" role="status">{w}</p></div>
  {/each}
  <ul class="list">
    {#each libs as l (l.id)}
      <li class="lrow">
        <span class="ico"><Icon name="library" size={18} /></span>
        <span class="grow">
          {#if editId === l.id}
            <span class="linkrow">
              <label class="sr-only" for={`edit-${l.id}`}>Library name</label>
              <input id={`edit-${l.id}`} class="input" bind:value={editName} />
              <button class="copy" onclick={() => saveName(l)}>Save</button>
              <button class="copy plain" onclick={() => (editId = null)}>Cancel</button>
            </span>
          {:else}
            <span class="nm">
              <span class="gname">{l.name}</span><span class="badge">{KIND_LABEL[l.kind]}</span>
              {#if l.bookLayout === "sermons"}<span class="badge">Sermons</span>{/if}
              {#if l.owner}<span class="badge owner">Owned by {who(l.owner)}</span>{/if}
            </span>
          {/if}
          <span class="mono">{l.prefix}</span>
          <span class="meta">{stats[l.id]?.itemCount ?? 0} {(stats[l.id]?.itemCount ?? 0) === 1 ? "item" : "items"} · {memberCount(l.id)} members</span>
          {#if l.kind !== "podcast"}<span class="meta">{scanText(l.id)}</span>{:else}<span class="meta">Feeds are checked every hour</span>{/if}
          {#if l.kind === "book"}
            <label class="switch">
              <input type="checkbox" checked={l.bookLayout === "sermons"} onchange={(e) => setLayout(l, e.currentTarget.checked)} />
              <span>Sermons</span>
            </label>
            <span class="meta">Each file is its own book. Top folders are preachers.</span>
          {/if}
          {#if scanNote[l.id]}<span class="ok" role="status">{scanNote[l.id]}</span>{/if}
          {#if l.kind !== "podcast" && stats[l.id]?.lastScan?.status === "failed"}
            <ScanGuardNotice libraryId={l.id} drive={l.prefix.startsWith("drive/")} onfinished={loadStats} />
          {/if}
          {#if l.purge}
            <span class="meta warnline">{l.purge.state === "running" ? "Deleting files…" : `Deleting files didn't finish: ${l.purge.remaining.objects} left (${compactBytes(l.purge.remaining.bytes)}). Delete again to retry.`}</span>
          {/if}
        </span>
        <span class="lbtns">
          {#if editId !== l.id}
            <button class="rev plain" aria-label={`Rename ${l.name}`} onclick={() => { editId = l.id; editName = l.name; }}>Rename</button>
          {/if}
          {#if l.kind !== "podcast"}
            <button class="rev plain" aria-label={`Rescan ${l.name}`} onclick={() => rescan(l)}>Rescan</button>
          {/if}
          <button class="rev" aria-label={`Delete ${l.name}`} onclick={() => openDelete(l)}>Delete</button>
        </span>
      </li>
    {/each}
  </ul>

  <h2 class="h2">New library</h2>
  <form class="newlib" onsubmit={createLibrary}>
    <div class="field">
      <label for="lib-name">Name</label>
      <input id="lib-name" class="input" bind:value={newName} />
    </div>
    <div class="field">
      <label for="lib-type">Type</label>
      <select id="lib-type" class="input" bind:value={newKind}>
        <option value="book">Audiobooks</option>
        <option value="music">Music</option>
        <option value="podcast">Podcasts</option>
      </select>
    </div>
    <div class="field">
      <label for="lib-prefix">Bucket prefix</label>
      <input id="lib-prefix" class="input" placeholder="books/classics/" bind:value={newPrefix} />
    </div>
    {#if newKind === "book"}
      <div class="field">
        <label class="switch" for="lib-sermons">
          <input id="lib-sermons" type="checkbox" bind:checked={newSermons} />
          <span>Sermons</span>
        </label>
        <span class="meta">Each file is its own book. Top folders are preachers.</span>
      </div>
    {/if}
    <button class="btn-primary pillbig" type="submit">Create library</button>
    {#each createWarnings as w (w)}<p class="note0" role="status">{w}</p>{/each}
  </form>

  <h2 class="h2">Uploads in progress</h2>
  {#if !adminUp || adminUp.uploads.length === 0}
    <p class="note">No uploads in progress.</p>
  {:else}
    <ul class="list" aria-label="Uploads in progress">
      {#each adminUp.uploads as u (u.id)}
        <li class="lrow">
          <span class="grow">
            <span class="gname sm">{who(u.user)} → {u.libraryName}</span>
            <span class="meta">
              {u.files.length} {u.files.length === 1 ? "file" : "files"} · {compactBytes(u.declaredBytes)} · last activity {timeAgo(u.updatedAt)}
            </span>
          </span>
          <button class="rev" aria-label={`Abort upload by ${who(u.user)}`} onclick={() => (abortTarget = u)}>Abort</button>
        </li>
      {/each}
    </ul>
  {/if}
{/if}

<Sheet open={abortTarget !== null} title="Abort this upload?" onclose={() => (abortTarget = null)}>
  {#if abortTarget}
    <p class="note0 sheetp">
      {who(abortTarget.user)}'s upload to {abortTarget.libraryName} stops and its unfinished files are discarded. Files already added stay.
    </p>
    <div class="sheetbtns">
      <button class="pill" onclick={() => (abortTarget = null)}>Cancel</button>
      <button class="pill danger" onclick={abortUpload}>Abort upload</button>
    </div>
  {/if}
</Sheet>

{#if delTarget}
  {#key delTarget.id}
    <DeleteLibrarySheet library={delTarget} onclose={() => (delTarget = null)} ondone={deleted} />
  {/key}
{/if}

<style>
  .pad { padding: 8px 16px 0; }
  .empty { margin: 24px 16px; text-align: center; color: var(--muted); font-size: 14px; }
  .list { list-style: none; margin: 4px 0 0; padding: 0; }
  .grow { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 4px; }
  .gname { font-size: 15px; font-weight: 600; color: var(--text); }
  .gname.sm { font-size: 14px; }
  .meta { font-size: 12px; color: var(--muted); }
  .warnline { color: var(--accent-text); }
  .badge { height: 22px; padding: 0 8px; border-radius: 11px; font-size: 11px; font-weight: 700; display: inline-flex; align-items: center; background: var(--chip); color: var(--text-2); }
  .badge.owner { background: var(--chip); color: var(--accent-text); }
  .h2 { margin: 24px 16px 6px; font-family: var(--font-display); font-size: 18px; font-weight: 700; }
  .note { margin: 0 16px 8px; font-size: 13px; line-height: 1.5; color: var(--muted); }
  .note0 { font-size: 12px; line-height: 1.5; color: var(--muted); }
  .pill { height: 48px; border-radius: 24px; background: var(--chip); font-size: 14px; font-weight: 700; }
  .pill.danger { background: none; border: 1px solid var(--bad); color: var(--danger-link); }
  .pillbig { border-radius: 24px; height: 48px; font-size: 15px; }
  .field label { font-size: 13px; font-weight: 600; color: var(--text-2); display: flex; gap: 6px; }
  .linkrow { display: flex; gap: 8px; }
  .linkrow .input { flex: 1; min-width: 0; height: 44px; font-size: 13px; padding: 0 10px; }
  .copy { height: 44px; min-width: 76px; padding: 0 14px; border-radius: 22px; background: var(--accent); color: var(--on-accent); font-size: 13px; font-weight: 700; }
  .copy.plain { background: var(--chip); color: var(--text); }
  .ok { margin: 0; font-size: 12px; color: var(--ok); }
  .ico { width: 40px; height: 40px; flex: none; border-radius: 8px; background: var(--surface-2); color: var(--accent-text); display: flex; align-items: center; justify-content: center; }
  .rev { height: 44px; padding: 0 12px; border-radius: 22px; background: var(--chip); color: var(--danger-link); font-size: 13px; font-weight: 700; }
  .rev.plain { color: var(--text-2); }
  .field { padding: 6px 16px; display: flex; flex-direction: column; gap: 6px; }
  select { height: 44px; border-radius: 6px; border: 1px solid var(--border); background: var(--chip); color: var(--text); padding: 0 12px; font-size: 14px; }
  .lrow { display: flex; align-items: center; gap: 12px; min-height: 72px; padding: 10px 16px; border-bottom: 1px solid var(--surface-2); }
  .nm { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
  .mono { font-size: 12px; color: var(--muted); font-family: ui-monospace, monospace; }
  .switch { display: inline-flex; align-items: center; gap: 8px; min-height: 44px; font-size: 13px; font-weight: 600; color: var(--text-2); }
  .switch input { width: 22px; height: 22px; }
  .lbtns { display: flex; flex-direction: column; gap: 4px; }
  .banner { padding: 10px 12px; border-radius: 8px; background: var(--accent-bg); color: var(--accent-text); font-size: 13px; display: flex; gap: 8px; align-items: center; }
  .sheetp { margin: 8px 0 0; font-size: 13px; }
  .sheetbtns { display: flex; gap: 8px; margin-top: 16px; }
  .sheetbtns > button { flex: 1; }
  .newlib { display: flex; flex-direction: column; gap: 4px; }
  .newlib > :global(button) { margin: 12px 16px 0; width: auto; }
  .newlib > .note0 { margin: 4px 16px 0; }
</style>
