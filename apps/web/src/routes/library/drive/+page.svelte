<script lang="ts">
import type { DriveStatus } from "@soundbucket/api";
import { onMount, tick } from "svelte";
import { goto } from "$app/navigation";
import { api } from "$lib/api/client";
import { session } from "$lib/auth/session.svelte";
import { driveOrApiMessage } from "$lib/drive/messages";
import Icon from "$lib/ui/Icon.svelte";
import Sheet from "$lib/ui/Sheet.svelte";
import StatusChip, { toDriveState } from "$lib/ui/StatusChip.svelte";
import { toast } from "$lib/ui/toast.svelte";

type Conn = Awaited<ReturnType<typeof api.driveConnections>>[number];

let status = $state<DriveStatus | null>(null);
let conns = $state<Conn[]>([]);
let loading = $state(true);
let error = $state<string | null>(null);

let renamingId = $state<string | null>(null);
let draft = $state("");
let renameBusy = $state(false);
let renameError = $state<string | null>(null);
let renameInput = $state<HTMLInputElement | null>(null);
let removing = $state<Conn | null>(null);
let removeBusy = $state(false);
let removeError = $state<string | null>(null);

const MODE_NAME: Record<string, string> = {
  byo: "My own Google app",
  service_account: "Service account",
  server: "Quick connect",
};

/** Drive libraries the user owns (grantees see shared ones in the normal list). */
const myDriveLibs = $derived(
  (session.me?.libraries ?? []).filter((l) => l.storageType === "gdrive" && l.owned !== false),
);
const isAdmin = $derived(session.me?.isAdmin ?? false);
const mine = $derived(isAdmin ? conns.filter((c) => c.owner.id === session.me?.id) : conns);
const others = $derived(isAdmin ? conns.filter((c) => c.owner.id !== session.me?.id) : []);
const canConnect = $derived(status?.canConnect ?? session.me?.drive?.canConnect ?? false);

function lastSync(c: Conn): string {
  if (!c.lastOkAt) return "Not synced yet";
  return `Last synced ${new Date(c.lastOkAt).toLocaleDateString()}`;
}

async function load() {
  loading = true;
  error = null;
  try {
    const [s, c] = await Promise.all([api.driveStatus(), api.driveConnections(isAdmin)]);
    status = s;
    conns = c;
  } catch (err) {
    error = driveOrApiMessage(err);
  } finally {
    loading = false;
  }
}

function displayName(c: Conn): string {
  return c.label || MODE_NAME[c.mode] || "Google Drive";
}

async function startRename(c: Conn) {
  renamingId = c.id;
  draft = c.label;
  renameError = null;
  await tick();
  renameInput?.focus();
}

async function saveRename(c: Conn) {
  const label = draft.trim();
  if (!label) {
    renameError = "Enter a name.";
    return;
  }
  if (renameBusy) return;
  renameBusy = true;
  renameError = null;
  try {
    const updated = await api.driveRenameConnection(c.id, label);
    conns = conns.map((x) => (x.id === c.id ? updated : x));
    renamingId = null;
    toast.show("Renamed.");
  } catch (err) {
    renameError = driveOrApiMessage(err);
  } finally {
    renameBusy = false;
  }
}

async function remove() {
  const c = removing;
  if (!c || removeBusy) return;
  removeBusy = true;
  removeError = null;
  try {
    const r = await api.driveDisconnect(c.id);
    removing = null;
    toast.show(r.revoked ? "Removed. Google was asked to revoke access." : "Removed.");
    await load();
  } catch (err) {
    removeError = driveOrApiMessage(err);
  } finally {
    removeBusy = false;
  }
}

onMount(load);
</script>

<svelte:head><title>Google Drive · SoundBucket</title></svelte:head>

{#snippet card(c: Conn)}
          <li class="card">
            <div class="top">
              <div class="grow">
                {#if renamingId === c.id}
                  <form
                    class="rename"
                    onsubmit={(ev) => {
                      ev.preventDefault();
                      void saveRename(c);
                    }}
                  >
                    <label class="sr-only" for={`rn-${c.id}`}>Connection name</label>
                    <input
                      id={`rn-${c.id}`}
                      bind:this={renameInput}
                      bind:value={draft}
                      maxlength="200"
                      autocomplete="off"
                      aria-invalid={renameError ? "true" : undefined}
                    />
                    <div class="acts">
                      <button type="submit" class="btn-primary" disabled={renameBusy}>Save</button>
                      <button
                        type="button"
                        class="btn-secondary"
                        disabled={renameBusy}
                        onclick={() => (renamingId = null)}>Cancel</button>
                    </div>
                    {#if renameError}<p class="err" role="alert">{renameError}</p>{/if}
                  </form>
                {:else}
                  <span class="nm">{displayName(c)}</span>
                {/if}
                {#if c.accountEmail}<span class="sub">{c.accountEmail}</span>{/if}
                {#if c.saEmail}<span class="sub">{c.saEmail}</span>{/if}
                <span class="sub owner">
                  Owner: {c.owner.id === session.me?.id ? "You" : c.owner.username}
                </span>
                <span class="sub">
                  {MODE_NAME[c.mode] ?? c.mode} · {c.libraries.length}
                  {c.libraries.length === 1 ? "library" : "libraries"}
                </span>
              </div>
              <StatusChip state={toDriveState(c.status)} />
            </div>
            {#if c.libraries.length > 0}
              <p class="sub used">
                Used by:
                {#each c.libraries as l, i (l.id)}
                  <a class="link-accent" href={`/library/drive/${encodeURIComponent(l.id)}`}>{l.name}</a
                  >{i < c.libraries.length - 1 ? ", " : ""}
                {/each}
              </p>
            {/if}
            <span class="sub">{lastSync(c)}</span>
            {#if c.status === "needs_reconnect"}
              <a class="btn-primary" href={`/library/drive/connect?connection=${encodeURIComponent(c.id)}`}>
                Reconnect
              </a>
            {/if}
            {#if renamingId !== c.id}
              <div class="acts">
                {#if c.status === "connected" && c.owner.id === session.me?.id}
                  <a
                    class="btn-secondary"
                    href={`/library/drive/add?connection=${encodeURIComponent(c.id)}`}
                    aria-label={`Add folders from ${displayName(c)}`}>Add folders</a>
                {/if}
                <button
                  type="button"
                  class="btn-secondary"
                  aria-label={`Rename ${displayName(c)}`}
                  onclick={() => startRename(c)}>Rename</button>
                <button
                  type="button"
                  class="btn-danger"
                  aria-label={`Remove ${displayName(c)}`}
                  onclick={() => {
                    removeError = null;
                    removing = c;
                  }}>Remove</button>
              </div>
            {/if}
          </li>
{/snippet}

<div class="wrap">
  <header>
    <a href="/library" class="back" aria-label="Back to Library"><Icon name="back" /></a>
    <h1 class="page-title">Google Drive</h1>
  </header>

  {#if loading}
    <p class="note" role="status">Loading…</p>
  {:else if error}
    <div class="panel" role="alert">
      <p>{error}</p>
      <button class="btn-secondary" onclick={load}>Try again</button>
    </div>
  {:else if !status?.enabled}
    <section class="panel">
      <h2>Not turned on here</h2>
      <p>Google Drive isn't turned on on this server.</p>
    </section>
  {:else}
    <p class="intro">
      Add music or audiobooks from your own Google Drive. Your audio stays in your Drive and uses
      your Google storage. Files are streamed through this server when you play them.
    </p>

    {#if mine.length === 0 && myDriveLibs.length === 0}
      <section class="panel" aria-labelledby="empty-h">
        <h2 id="empty-h">Nothing connected yet</h2>
        <p>
          SoundBucket reads the folder you choose in your Google Drive and plays it here. It never
          copies your files to this server.
        </p>
        <p>Your audio stays in your Drive and counts against your Google storage, not this server's.</p>
        <p>Files are streamed through this server when you play them, not sent to your phone.</p>
      </section>
    {/if}

    {#if mine.length > 0}
      <h2 class="h2">Your connections</h2>
      <ul class="cards">
        {#each mine as c (c.id)}
          {@render card(c)}
        {/each}
      </ul>
    {/if}

    {#if others.length > 0}
      <h2 class="h2">Other users' connections</h2>
      <ul class="cards" aria-label="Other users' connections">
        {#each others as c (c.id)}
          {@render card(c)}
        {/each}
      </ul>
    {/if}

    {#if myDriveLibs.length > 0}
      <h2 class="h2">Your Drive libraries</h2>
      <nav aria-label="Your Drive libraries" class="list">
        {#each myDriveLibs as l (l.id)}
          <a href={`/library/drive/${encodeURIComponent(l.id)}`} class="row">
            <span class="ico"><Icon name="library" /></span>
            <span class="txt">
              <span class="t">{l.name}</span>
              <span class="s">
                <span class="badge">Google Drive</span>
                {l.uploads?.available === false ? "Uploads off" : "Uploads on"}
              </span>
            </span>
            <Icon name="chevron" size={18} />
          </a>
        {/each}
      </nav>
    {/if}

    {#if canConnect}
      <div class="out">
        <button class="btn-primary big" onclick={() => goto("/library/drive/connect")}>
          Add a Google Drive library
        </button>
      </div>
    {:else}
      <p class="note">An administrator has not enabled Google Drive for your account.</p>
    {/if}
  {/if}
</div>

<Sheet
  open={removing !== null}
  title="Remove this connection?"
  onclose={() => {
    if (!removeBusy) removing = null;
  }}
>
  {#if removing && removing.libraries.length === 0}
    <p class="msg">Remove this connection? SoundBucket asks Google to revoke its access.</p>
  {:else if removing}
    <p class="msg">
      This disconnects {displayName(removing)}. The {removing.libraries.length}
      {removing.libraries.length === 1 ? "library" : "libraries"} using it
      ({removing.libraries.map((l) => l.name).join(", ")}) will show as Disconnected until
      reconnected. It does not delete {removing.libraries.length === 1 ? "it" : "them"}.
    </p>
  {/if}
  {#if removeError}<p class="err" role="alert">{removeError}</p>{/if}
  <div class="btns">
    <button type="button" class="btn-secondary" disabled={removeBusy} onclick={() => (removing = null)}>
      Keep connection
    </button>
    <button type="button" class="btn-danger" disabled={removeBusy} onclick={remove}>Remove</button>
  </div>
</Sheet>

<style>
  .wrap { padding: 16px 0 32px; max-width: var(--col); margin: 0 auto; }
  header { display: flex; align-items: center; gap: 8px; padding: 0 16px; }
  .back { width: 44px; height: 44px; display: flex; align-items: center; justify-content: center; color: var(--muted); }
  .intro, .note { margin: 12px 16px 0; font-size: 13px; line-height: 1.5; color: var(--muted); }
  .h2 { margin: 24px 16px 8px; font-family: var(--font-display); font-size: 18px; font-weight: 700; }
  .panel { margin: 16px; padding: 16px; border-radius: 12px; background: var(--surface-2); }
  .panel h2 { font-family: var(--font-display); font-size: 17px; margin-bottom: 8px; }
  .panel p { font-size: 14px; line-height: 1.5; color: var(--text-2); margin-bottom: 8px; }
  .cards { list-style: none; margin: 0 16px; padding: 0; display: flex; flex-direction: column; gap: 10px; }
  .card { display: flex; flex-direction: column; gap: 8px; padding: 14px; border-radius: 12px; background: var(--surface-2); }
  .top { display: flex; justify-content: space-between; align-items: flex-start; gap: 10px; }
  .grow { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
  .nm { font-weight: 600; font-size: 15px; overflow-wrap: anywhere; }
  .sub { font-size: 12px; color: var(--muted); overflow-wrap: anywhere; }
  .used { line-height: 1.6; }
  .used a { display: inline-block; padding: 2px 0; }
  .acts { display: flex; flex-wrap: wrap; gap: 8px; }
  .acts button, .acts a { min-height: 44px; display: inline-flex; align-items: center; }
  .rename { display: flex; flex-direction: column; gap: 8px; }
  .rename input { width: 100%; min-height: 44px; padding: 0 12px; border-radius: 8px; background: var(--surface); color: var(--text); font-size: 15px; }
  .err { font-size: 13px; color: var(--danger-link); }
  .msg { font-size: 14px; line-height: 1.5; color: var(--text-2); margin-bottom: 12px; }
  .btns { display: flex; flex-wrap: wrap; gap: 8px; justify-content: flex-end; }
  .btns button { min-height: 48px; }
  .list { margin-top: 8px; border-top: 1px solid var(--surface-2); display: flex; flex-direction: column; }
  .row { display: flex; align-items: center; gap: 14px; min-height: 64px; padding: 8px 16px; border-bottom: 1px solid var(--surface-2); color: var(--muted); }
  .ico { width: 40px; height: 40px; flex: none; border-radius: 8px; background: var(--surface-2); color: var(--accent-text); display: flex; align-items: center; justify-content: center; }
  .txt { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
  .t { font-size: 15px; font-weight: 600; color: var(--text); }
  .badge { display: inline-block; padding: 0 6px; margin-right: 6px; border-radius: 4px; background: var(--chip); color: var(--text-2); font-size: 11px; font-weight: 600; }
  .out { margin: 24px 16px 0; }
  .big { width: 100%; min-height: 48px; }
</style>
