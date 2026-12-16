<script lang="ts">
import type { OAuthConnection } from "@soundbucket/api";
import { onMount } from "svelte";
import { ApiError, api } from "$lib/api/client";
import { errorMessage } from "$lib/api/messages";
import { timeAgo } from "$lib/format";
import Icon from "$lib/ui/Icon.svelte";
import Sheet from "$lib/ui/Sheet.svelte";
import { toast } from "$lib/ui/toast.svelte";
import { scopeInfo } from "./scopes";

let items = $state<OAuthConnection[] | null>(null);
let error = $state<string | null>(null);
/** The server has no connections API (assistants are switched off): show nothing. */
let unavailable = $state(false);
let confirming = $state<OAuthConnection | null>(null);
let busy = $state(false);
let sheetError = $state<string | null>(null);

async function load() {
  try {
    items = (await api.myConnections()).connections;
    error = null;
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) unavailable = true;
    else error = errorMessage(err);
  }
}

async function disconnect() {
  const c = confirming;
  if (!c || busy) return;
  busy = true;
  sheetError = null;
  try {
    await api.disconnectConnection(c.id);
    items = (items ?? []).filter((x) => x.id !== c.id);
    confirming = null;
    toast.show(`${c.clientName} disconnected.`);
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) {
      items = (items ?? []).filter((x) => x.id !== c.id);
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

{#if !unavailable}
  <h2 class="section-title sec">Connected apps</h2>
  <p class="s intro">
    Apps you let work with your library, like Claude. Disconnecting one stops it at once.
  </p>
  {#if error}<p class="alert msg" role="status">{error}</p>{/if}
  {#if items}
    {#if items.length === 0}
      <div class="empty" data-testid="connections-empty">
        <span class="ico"><Icon name="shield-check" /></span>
        <span class="txt">
          <span class="t">No apps are connected</span>
          <span class="s">
            You can ask Claude to build playlists, find music and more.
            <a class="link-accent" href="/connect">How to connect Claude</a>
          </span>
        </span>
      </div>
    {:else}
      <ul class="list" aria-label="Connected apps">
        {#each items as c (c.id)}
          <li class="row">
            <span class="txt">
              <span class="name">{c.clientName}</span>
              <span class="s" data-testid="client-origin">
                {c.clientKind === "metadata" && c.clientHost
                  ? c.clientHost
                  : "Unverified app (self-registered)"}
              </span>
              <span class="chips">
                {#each c.scopes as s (s)}<span class="chip">{scopeInfo(s).chip}</span>{/each}
              </span>
              <span class="s">
                Connected {timeAgo(c.createdAt)} · {c.lastUsedAt
                  ? `last used ${timeAgo(c.lastUsedAt)}`
                  : "not used yet"}
              </span>
            </span>
            <button
              class="revoke"
              aria-label={`Disconnect ${c.clientName}`}
              onclick={() => {
                sheetError = null;
                confirming = c;
              }}>Disconnect</button>
          </li>
        {/each}
      </ul>
      <p class="s more"><a class="link-accent" href="/connect">How to connect Claude</a></p>
    {/if}
  {/if}

  <Sheet
    open={confirming !== null}
    title="Disconnect this app?"
    onclose={() => {
      if (!busy) confirming = null;
    }}
  >
    <p class="s">
      {confirming?.clientName} will stop working with your library right away. You can connect it
      again later.
    </p>
    {#if sheetError}<p class="alert gap" role="alert">{sheetError}</p>{/if}
    <div class="btns">
      <button type="button" class="btn-secondary" onclick={() => (confirming = null)} disabled={busy}>
        Keep connected
      </button>
      <button type="button" class="btn-danger" onclick={disconnect} disabled={busy}>
        Disconnect
      </button>
    </div>
  </Sheet>
{/if}

<style>
  .sec { margin: 32px 16px 8px; }
  .s { font-size: 12px; color: var(--muted); line-height: 1.5; }
  .intro { margin: -4px 16px 8px; }
  .msg { margin: 0 16px 8px; }
  .list { list-style: none; margin: 0; padding: 0; }
  .row { display: flex; align-items: center; gap: 12px; padding: 10px 8px 10px 16px; }
  .txt { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 4px; }
  .name { font-size: 14px; font-weight: 600; overflow-wrap: anywhere; }
  .chips { display: flex; flex-wrap: wrap; gap: 4px; }
  .chip { padding: 2px 8px; border-radius: 10px; background: var(--chip); color: var(--text-2); font-size: 11px; font-weight: 600; }
  .revoke { height: 48px; padding: 0 14px; border-radius: 24px; background: var(--chip); color: var(--danger-link); font-size: 13px; font-weight: 700; flex: none; }
  .more { margin: 4px 16px 8px; }
  .more a, .empty a { display: inline-flex; align-items: center; min-height: 44px; }
  .empty { margin: 0 16px; background: var(--surface-2); border-radius: 8px; padding: 16px; display: flex; align-items: flex-start; gap: 12px; }
  .ico { width: 40px; height: 40px; flex: none; border-radius: 8px; background: var(--chip); color: var(--dim); display: flex; align-items: center; justify-content: center; }
  .t { font-size: 15px; font-weight: 600; }
  .gap { margin-top: 12px; }
  .btns { display: flex; gap: 8px; margin-top: 16px; }
  .btns > :global(button) { flex: 1; height: 48px; }
</style>
