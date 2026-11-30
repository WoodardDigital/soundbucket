<script lang="ts">
import type { AdminOAuthConnection } from "@soundbucket/api";
import { onMount } from "svelte";
import { ApiError, api } from "$lib/api/client";
import { errorMessage } from "$lib/api/messages";
import { scopeInfo } from "$lib/connect/scopes";
import { timeAgo } from "$lib/format";
import Sheet from "$lib/ui/Sheet.svelte";
import { toast } from "$lib/ui/toast.svelte";

let loaded = $state(false);
let items = $state<AdminOAuthConnection[]>([]);
let error = $state<string | null>(null);
let off = $state(false);
let filter = $state("");
let confirming = $state<AdminOAuthConnection | null>(null);
let busy = $state(false);
let sheetError = $state<string | null>(null);

const people = $derived(
  [...new Map(items.map((c) => [c.userId, c.username])).entries()].sort((a, b) =>
    a[1].localeCompare(b[1]),
  ),
);
const shown = $derived(filter ? items.filter((c) => c.userId === filter) : items);

async function load() {
  error = null;
  try {
    items = (await api.adminConnections()).connections;
    if (filter && !items.some((c) => c.userId === filter)) filter = "";
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) off = true;
    else error = errorMessage(err);
  }
  loaded = true;
}

async function revoke() {
  const c = confirming;
  if (!c || busy) return;
  busy = true;
  sheetError = null;
  try {
    await api.adminRevokeConnection(c.id);
    items = items.filter((x) => x.id !== c.id);
    confirming = null;
    toast.show(`${c.clientName} disconnected for ${c.username}.`);
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) {
      items = items.filter((x) => x.id !== c.id);
      confirming = null;
    } else {
      sheetError = errorMessage(err);
    }
  } finally {
    busy = false;
  }
}

onMount(() => {
  void load();
});
</script>

{#if !loaded}
  <p class="empty" aria-busy="true">Loading…</p>
{:else if off}
  <p class="note">Connecting AI assistants is turned off on this server.</p>
{:else if error}
  <div class="pad"><div class="alert" role="alert">{error}</div></div>
  <div class="pad"><button class="btn-secondary" onclick={() => load()}>Try again</button></div>
{:else}
  <h2 class="h2">Connected apps</h2>
  <p class="note">
    Assistants people have connected to their own library. Disconnecting one stops it at once; the
    person can connect it again.
  </p>
  {#if items.length === 0}
    <p class="note" data-testid="no-connections">Nobody has connected an app.</p>
  {:else}
    {#if people.length > 1}
      <div class="field">
        <label for="conn-user">Show</label>
        <select id="conn-user" bind:value={filter}>
          <option value="">Everyone</option>
          {#each people as [id, name] (id)}<option value={id}>{name}</option>{/each}
        </select>
      </div>
    {/if}
    <ul class="list" aria-label="Connections">
      {#each shown as c (c.id)}
        <li class="row">
          <span class="grow">
            <span class="gname">{c.clientName}</span>
            <span class="meta">{c.username}</span>
            <span class="chips">
              {#each c.scopes as s (s)}<span class="chip">{scopeInfo(s).chip}</span>{/each}
            </span>
            <span class="meta">
              Connected {timeAgo(c.createdAt)} · {c.lastUsedAt
                ? `last used ${timeAgo(c.lastUsedAt)}`
                : "not used yet"}
            </span>
          </span>
          <button
            class="rev"
            aria-label={`Disconnect ${c.clientName} for ${c.username}`}
            onclick={() => {
              sheetError = null;
              confirming = c;
            }}>Disconnect</button>
        </li>
      {/each}
    </ul>
  {/if}

  <Sheet
    open={confirming !== null}
    title="Disconnect this app?"
    onclose={() => {
      if (!busy) confirming = null;
    }}
  >
    <p class="meta">
      {confirming?.clientName} will stop working for {confirming?.username} right away.
    </p>
    {#if sheetError}<p class="alert gap" role="alert">{sheetError}</p>{/if}
    <div class="btns">
      <button type="button" class="btn-secondary" onclick={() => (confirming = null)} disabled={busy}>
        Keep connected
      </button>
      <button type="button" class="btn-danger" onclick={revoke} disabled={busy}>Disconnect</button>
    </div>
  </Sheet>
{/if}

<style>
  .pad { padding: 8px 16px 0; }
  .empty { margin: 48px 16px; text-align: center; color: var(--muted); font-size: 14px; }
  .h2 { margin: 24px 16px 6px; font-family: var(--font-display); font-size: 18px; font-weight: 700; }
  .note { margin: 0 16px 8px; font-size: 13px; line-height: 1.5; color: var(--muted); }
  .meta { font-size: 12px; color: var(--muted); line-height: 1.5; }
  .field { padding: 6px 16px; display: flex; flex-direction: column; gap: 6px; }
  .field label { font-size: 13px; font-weight: 600; color: var(--text-2); }
  select { height: 44px; border-radius: 6px; border: 1px solid var(--border); background: var(--chip); color: var(--text); padding: 0 12px; font-size: 14px; }
  .list { list-style: none; margin: 4px 0 0; padding: 0; }
  .row { display: flex; align-items: center; gap: 12px; padding: 10px 8px 10px 16px; border-bottom: 1px solid var(--surface-2); }
  .grow { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 4px; }
  .gname { font-size: 15px; font-weight: 600; color: var(--text); overflow-wrap: anywhere; }
  .chips { display: flex; flex-wrap: wrap; gap: 4px; }
  .chip { padding: 2px 8px; border-radius: 10px; background: var(--chip); color: var(--text-2); font-size: 11px; font-weight: 600; }
  .rev { height: 48px; padding: 0 14px; border-radius: 24px; background: var(--chip); color: var(--danger-link); font-size: 13px; font-weight: 700; flex: none; }
  .gap { margin-top: 12px; }
  .btns { display: flex; gap: 8px; margin-top: 16px; }
  .btns > :global(button) { flex: 1; height: 48px; }
</style>
