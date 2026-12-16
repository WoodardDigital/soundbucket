<script lang="ts">
import type { DriveConnection } from "@soundbucket/api";
import { onMount } from "svelte";
import { page } from "$app/state";
import { ApiError, api, type DriveStatusView } from "$lib/api/client";
import { session } from "$lib/auth/session.svelte";
import {
  type AddRow,
  addFoldersBlock,
  buildRows,
  createRequest,
  nameProblems,
  ROW_KIND_LABEL,
  type RowKind,
  rowKindOptions,
  selectedRows,
} from "$lib/drive/add-folders";
import FolderBrowser from "$lib/drive/FolderBrowser.svelte";
import { driveOrApiMessage } from "$lib/drive/messages";
import type { ConnectMode, Crumb } from "$lib/drive/wizard";
import Icon from "$lib/ui/Icon.svelte";

const MAX_PAGES = 10;

let status = $state<DriveStatusView | null>(null);
let conn = $state<DriveConnection | null>(null);
let loading = $state(true);
let error = $state<string | null>(null);
let top = $state<Crumb | null>(null);
let listing = $state(false);
let rows = $state<AddRow[]>([]);
let creating = $state(false);
let showProblems = $state(false);
let done = $state(false);
/** Drive folder ids that already root a Drive library, across the user's connections. */
let usedRoots = $state<Set<string>>(new Set());

const block = $derived(conn ? addFoldersBlock(conn) : null);
const takenNames = $derived(new Set((session.me?.libraries ?? []).map((l) => l.name)));
const kinds = $derived(conn ? rowKindOptions(conn, status?.readOnly === true) : []);
const picked = $derived(selectedRows(rows));
const problems = $derived(nameProblems(rows, takenNames));
const created = $derived(rows.filter((r) => r.createdId !== null));
const failed = $derived(rows.filter((r) => r.error !== null && r.createdId === null));

async function init() {
  loading = true;
  try {
    const id = page.url.searchParams.get("connection");
    if (!id) {
      error = "Choose a connection first.";
      return;
    }
    const [s, c, all] = await Promise.all([
      api.driveStatus(),
      api.driveConnection(id),
      api.driveConnections().catch(() => []),
    ]);
    status = s;
    conn = c;
    const roots = new Set<string>();
    for (const x of [c, ...all]) {
      for (const l of x.libraries) if (l.rootId) roots.add(l.rootId);
    }
    usedRoots = roots;
  } catch (err) {
    error = driveOrApiMessage(err);
  } finally {
    loading = false;
  }
}

onMount(init);

/** The top folder was chosen: list its immediate subfolders (every page), then make the rows. */
async function chooseTop(folder: Crumb) {
  if (!conn) return;
  top = folder;
  listing = true;
  error = null;
  rows = [];
  done = false;
  showProblems = false;
  try {
    const entries: { id: string; name: string }[] = [];
    let token: string | undefined;
    for (let i = 0; i < MAX_PAGES; i++) {
      const res = await api.driveListFolders(conn.id, folder.id, token);
      for (const e of res.entries)
        if (e.kind === "folder") entries.push({ id: e.id, name: e.name });
      if (!res.nextPageToken) break;
      token = res.nextPageToken;
    }
    rows = buildRows({ entries, topName: folder.name, usedRootIds: usedRoots, takenNames });
  } catch (err) {
    error = driveOrApiMessage(err);
    top = null;
  } finally {
    listing = false;
  }
}

function chooseAnother() {
  top = null;
  rows = [];
  error = null;
  done = false;
}

async function createAll() {
  if (!conn || creating) return;
  showProblems = true;
  if (problems.size > 0 || picked.length === 0) return;
  creating = true;
  error = null;
  for (const row of picked) {
    row.error = null;
    try {
      const { library } = await api.createUserLibrary(createRequest(row, conn.id));
      row.createdId = library.id;
      row.include = false;
      await api.scanLibrary(library.id).catch(() => null);
    } catch (err) {
      row.error =
        err instanceof ApiError && err.code === "name_taken"
          ? "That name is already taken. Choose another name and try again."
          : driveOrApiMessage(err);
    }
  }
  creating = false;
  done = true;
  await session.refreshMe().catch(() => undefined);
}

function setKind(row: AddRow, kind: RowKind) {
  row.kind = kind;
}
</script>

<svelte:head><title>Add folders · SoundBucket</title></svelte:head>

<div class="wrap">
  <header>
    <a href="/library/drive" class="back" aria-label="Back to Google Drive"><Icon name="back" /></a>
    <h1 class="page-title">Add folders</h1>
  </header>

  {#if loading}
    <p class="note" role="status">Loading…</p>
  {:else if !conn}
    <p class="err" role="alert">{error ?? "That connection was not found."}</p>
  {:else if block === "needs_reconnect"}
    <section class="panel">
      <p>This connection needs to be reconnected before you can add folders.</p>
      <a class="btn-primary" href={`/library/drive/connect?connection=${encodeURIComponent(conn.id)}`}>
        Reconnect
      </a>
    </section>
  {:else if block === "file_scope"}
    <section class="panel">
      <p>
        This connection can only use the SoundBucket folder it made in your Google Drive, so there are no
        other folders to choose from. To add more folders, connect with a broader permission or a service
        account.
      </p>
      <a class="btn-secondary" href="/library/drive">Back to Google Drive</a>
    </section>
  {:else}
    {#if error}<p class="err" role="alert">{error}</p>{/if}

    {#if !top}
      <p class="intro">
        Choose a folder. Each folder inside it can become its own library, with no need to sign in to Google
        again.
      </p>
      <FolderBrowser connectionId={conn.id} mode={conn.mode as ConnectMode} onchoose={chooseTop} />
    {:else}
      <p class="intro">
        Folders in <strong>{top.name}</strong>.
        <button type="button" class="link" onclick={chooseAnother}>Choose a different folder</button>
      </p>
      <p class="intro">Check each folder's type before adding: it can't be changed later.</p>

      {#if listing}
        <p class="note" role="status">Loading folders…</p>
      {:else if rows.length === 0}
        <p class="note">There are no folders inside {top.name}.</p>
      {:else}
        <ul class="rows" aria-label="Folders">
          {#each rows as r (r.id)}
            {@const problem = showProblems && r.include ? problems.get(r.id) : undefined}
            <li class="row" class:used={r.alreadyLibrary || r.createdId !== null}>
              <label class="inc">
                <input
                  type="checkbox"
                  bind:checked={r.include}
                  disabled={r.alreadyLibrary || r.createdId !== null || creating}
                  aria-label={`Include ${r.folderName}`}
                />
                <span class="fn">{r.folderName}</span>
              </label>
              {#if r.alreadyLibrary}
                <span class="chip">Already a library</span>
              {:else if r.createdId}
                <span class="chip ok">Created</span>
                <a class="link-accent" href={`/library/drive/${encodeURIComponent(r.createdId)}`}>
                  {r.name}
                </a>
              {:else}
                <div class="fields">
                  <label class="f">
                    <span class="sr-only">Library name for {r.folderName}</span>
                    <input
                      type="text"
                      bind:value={r.name}
                      maxlength="100"
                      autocomplete="off"
                      disabled={creating}
                      aria-label={`Library name for ${r.folderName}`}
                      aria-invalid={problem || r.error ? "true" : undefined}
                    />
                  </label>
                  <label class="f">
                    <span class="sr-only">Type for {r.folderName}</span>
                    <select
                      value={r.kind}
                      disabled={creating}
                      aria-label={`Type for ${r.folderName}`}
                      onchange={(e) => setKind(r, e.currentTarget.value as RowKind)}
                    >
                      {#each kinds as k (k.value)}
                        <option value={k.value}>{k.label}</option>
                      {/each}
                      {#if !kinds.some((k) => k.value === r.kind)}
                        <option value={r.kind}>{ROW_KIND_LABEL[r.kind]}</option>
                      {/if}
                    </select>
                  </label>
                </div>
                {#if r.nameNote && !r.error}<p class="hint">{r.nameNote}</p>{/if}
                {#if problem}<p class="err" role="alert">{problem}</p>{/if}
                {#if r.error}<p class="err" role="alert">{r.error}</p>{/if}
              {/if}
            </li>
          {/each}
        </ul>

        {#if done}
          <p class="summary" role="status">
            {created.length} of {created.length + failed.length} created.
            {#if failed.length > 0}Fix the ones marked above and create them again.{/if}
          </p>
        {/if}

        <div class="out">
          <button
            type="button"
            class="btn-primary big"
            disabled={creating || picked.length === 0}
            onclick={createAll}
          >
            {creating ? "Creating…" : `Create ${picked.length} ${picked.length === 1 ? "library" : "libraries"}`}
          </button>
          {#if created.length > 0}
            <a class="btn-secondary big" href="/library/drive">Done</a>
          {/if}
        </div>
      {/if}
    {/if}
  {/if}
</div>

<style>
  .wrap { padding: 16px 16px 32px; max-width: var(--col); margin: 0 auto; }
  header { display: flex; align-items: center; gap: 8px; }
  .back { width: 44px; height: 44px; display: flex; align-items: center; justify-content: center; color: var(--muted); }
  .intro, .note, .hint { margin: 12px 0 0; font-size: 13px; line-height: 1.5; color: var(--muted); }
  .hint { margin: 0; font-size: 12px; }
  .link { color: var(--accent-text); text-decoration: underline; min-height: 44px; padding: 0 4px; }
  .panel { margin: 16px 0; padding: 16px; border-radius: 12px; background: var(--surface-2); display: flex; flex-direction: column; gap: 10px; }
  .panel p { font-size: 14px; line-height: 1.5; color: var(--text-2); }
  .rows { list-style: none; margin: 12px 0 0; padding: 0; display: flex; flex-direction: column; gap: 10px; }
  .row { display: flex; flex-direction: column; gap: 8px; padding: 12px; border-radius: 12px; background: var(--surface-2); }
  .row.used { opacity: 0.8; }
  .inc { display: flex; align-items: center; gap: 10px; min-height: 44px; }
  .inc input { width: 22px; height: 22px; }
  .fn { font-weight: 600; font-size: 15px; overflow-wrap: anywhere; }
  .fields { display: flex; flex-wrap: wrap; gap: 8px; }
  .f { flex: 1 1 180px; display: flex; }
  .f input, .f select { width: 100%; min-height: 44px; padding: 0 12px; border-radius: 8px; background: var(--surface); color: var(--text); font-size: 15px; }
  .chip { align-self: flex-start; padding: 2px 8px; border-radius: 6px; background: var(--chip); color: var(--text-2); font-size: 12px; font-weight: 600; }
  .chip.ok { color: var(--accent-text); }
  .err { font-size: 13px; color: var(--danger-link); margin: 0; }
  .summary { margin: 12px 0 0; font-size: 14px; }
  .out { margin-top: 16px; display: flex; flex-direction: column; gap: 8px; }
  .big { width: 100%; min-height: 48px; text-align: center; }
</style>
