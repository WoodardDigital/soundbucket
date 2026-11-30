<script lang="ts">
import type { MusicRequestView } from "@soundbucket/api";
import { onMount } from "svelte";
import { goto } from "$app/navigation";
import { api } from "$lib/api/client";
import { session } from "$lib/auth/session.svelte";
import { playAlbumFrom } from "$lib/music/play";
import RequestCover from "$lib/requests/RequestCover.svelte";
import {
  canDelete,
  chipLabel,
  IN_FLIGHT,
  metaLine,
  requestError,
  sentToLidarr,
  statusLine,
} from "$lib/requests/status";
import { requestsStore, writeSeen } from "$lib/requests/store.svelte";
import Icon from "$lib/ui/Icon.svelte";
import Sheet from "$lib/ui/Sheet.svelte";
import { toast } from "$lib/ui/toast.svelte";

const POLL_MS = 30_000;

let rows = $state<MusicRequestView[]>([]);
let cursor = $state<string | null>(null);
let loaded = $state(false);
let error = $state<string | null>(null);
let more = $state(false);
let cancelling = $state<string | null>(null);
let deleting = $state<MusicRequestView | null>(null);
let deleteBusy = $state(false);

const approver = $derived(requestsStore.canApprove);
const inFlight = $derived(rows.some((r) => IN_FLIGHT.includes(r.status)));

async function load(quiet = false): Promise<void> {
  if (!quiet) error = null;
  try {
    const r = await api.requests({ mine: true, limit: 50 });
    rows = r.requests;
    cursor = r.nextCursor;
    if (session.userId) writeSeen(session.userId);
    requestsStore.availableCount = 0;
  } catch (err) {
    if (!quiet || !loaded) error = requestError(err);
  } finally {
    loaded = true;
  }
}

async function loadMore(): Promise<void> {
  if (!cursor || more) return;
  more = true;
  try {
    const r = await api.requests({ mine: true, limit: 50, cursor });
    rows = [...rows, ...r.requests];
    cursor = r.nextCursor;
  } catch (err) {
    toast.show(requestError(err));
  } finally {
    more = false;
  }
}

onMount(() => {
  void requestsStore.load().then(() => {
    if (requestsStore.enabled) void load();
    else {
      if (!requestsStore.config) error = "Couldn't load your requests.";
      loaded = true;
    }
  });
});

// While anything is in flight the page keeps itself fresh.
$effect(() => {
  if (!inFlight || session.offline) return;
  const t = setInterval(() => void load(true), POLL_MS);
  return () => clearInterval(t);
});

async function cancel(r: MusicRequestView): Promise<void> {
  if (cancelling) return;
  cancelling = r.id;
  try {
    const next = await api.cancelRequest(r.id);
    rows = rows.map((x) => (x.id === r.id ? next : x));
    toast.show("Request cancelled");
  } catch (err) {
    toast.show(requestError(err));
  } finally {
    cancelling = null;
  }
}

async function doDelete(r: MusicRequestView): Promise<void> {
  if (deleteBusy) return;
  deleteBusy = true;
  try {
    await api.deleteRequest(r.id);
    rows = rows.filter((x) => x.id !== r.id);
    deleting = null;
    toast.show("Request deleted");
  } catch (err) {
    toast.show(requestError(err));
  } finally {
    deleteBusy = false;
  }
}

function back(): void {
  if (history.length > 1) history.back();
  else void goto("/music");
}
</script>

<svelte:head><title>My requests · SoundBucket</title></svelte:head>

<div class="wrap">
  <header>
    <button class="backbtn" aria-label="Back" onclick={back}><Icon name="back" /></button>
    <h1 class="page-title">My requests</h1>
    {#if requestsStore.canRequest}
      <a class="new" href="/music/requests/new">Request an album</a>
    {/if}
  </header>

  {#if loaded && requestsStore.config && !requestsStore.enabled}
    <p class="hint" role="status">Album requests aren't available right now.</p>
  {:else if error}
    <div class="alert" role="alert"><Icon name="alert" size={20} />{error}</div>
    <div class="pad"><button class="btn-secondary" onclick={() => void load()}>Try again</button></div>
  {:else if !loaded}
    <p class="hint" aria-busy="true">Loading…</p>
  {:else if rows.length === 0}
    <p class="hint">You haven't asked for any albums yet.</p>
  {:else}
    <ul class="list" aria-label="Your requests">
      {#each rows as r (r.id)}
        <li class="card" data-status={r.status}>
          <div class="art"><RequestCover src={r.cover} title={r.title} /></div>
          <div class="txt">
            <span class="t">{r.title}</span>
            <span class="s">{metaLine({ ...r, secondaryTypes: [] })}</span>
            <span class="line">
              <span class="chip" class:ok={r.status === "available"} class:bad={r.status === "failed" || r.status === "rejected"}>
                {chipLabel(r.status)}
              </span>
              <span class="st">{statusLine(r)}</span>
            </span>
            {#if !r.mine}<span class="s">You're following this request.</span>{/if}
            {#if r.status === "available" && r.itemId}
              <span class="btns">
                <button class="btn-primary b" onclick={() => void playAlbumFrom(r.itemId ?? "", null)}>
                  Play
                </button>
                <a class="btn-secondary b" href={`/music/albums/${r.itemId}`}>Open album</a>
                {#if canDelete(r, { approver })}
                  <button class="btn-secondary b" onclick={() => (deleting = r)}>Delete</button>
                {/if}
              </span>
            {:else if (r.status === "pending_approval" && r.mine) || canDelete(r, { approver })}
              <span class="btns">
                {#if r.status === "pending_approval" && r.mine}
                  <button
                    class="btn-secondary b"
                    disabled={cancelling === r.id}
                    onclick={() => void cancel(r)}>Cancel request</button
                  >
                {/if}
                {#if canDelete(r, { approver })}
                  <button class="btn-secondary b" onclick={() => (deleting = r)}>Delete</button>
                {/if}
              </span>
            {/if}
          </div>
        </li>
      {/each}
    </ul>
    {#if cursor}
      <div class="pad">
        <button class="btn-secondary" disabled={more} onclick={() => void loadMore()}>
          Show more
        </button>
      </div>
    {/if}
  {/if}
</div>

<Sheet open={deleting !== null} title="Delete this request?" onclose={() => (deleting = null)}>
  {#if deleting && sentToLidarr(deleting.status)}
    <p class="q">
      This stops tracking <strong>{deleting.title}</strong> here and removes it from every list. It does
      not remove anything from Lidarr, so Lidarr may still fetch it.
    </p>
  {:else}
    <p class="q">
      <strong>{deleting?.title}</strong> will be removed from your requests. This can't be undone.
    </p>
  {/if}
  <div class="sbtns">
    <button class="btn-secondary" onclick={() => (deleting = null)}>Keep it</button>
    <button class="btn-primary" disabled={deleteBusy} onclick={() => deleting && void doDelete(deleting)}>
      Delete request
    </button>
  </div>
</Sheet>

<style>
  .wrap {
    padding: 8px 0 24px;
  }
  header {
    display: flex;
    align-items: center;
    gap: 4px;
    padding: 0 16px 0 8px;
  }
  header :global(.page-title) {
    flex: 1;
    font-size: 22px;
  }
  .backbtn {
    width: 48px;
    height: 48px;
    flex: none;
    display: flex;
    align-items: center;
    justify-content: center;
    border-radius: 50%;
  }
  .new {
    min-height: 44px;
    padding: 0 14px;
    border-radius: 22px;
    display: inline-flex;
    align-items: center;
    background: var(--chip);
    font-size: 13px;
    font-weight: 700;
  }
  .alert {
    margin: 16px;
  }
  .pad {
    padding: 8px 16px;
  }
  .hint {
    margin: 32px 16px;
    text-align: center;
    color: var(--muted);
    font-size: 14px;
  }
  .list {
    list-style: none;
    margin: 8px 0 0;
    padding: 0;
  }
  .card {
    display: flex;
    align-items: flex-start;
    gap: 12px;
    padding: 10px 16px;
  }
  .art {
    width: 64px;
    flex: none;
  }
  .txt {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 3px;
  }
  .t {
    font-size: 14px;
    font-weight: 600;
    overflow-wrap: anywhere;
  }
  .s {
    font-size: 12px;
    color: var(--muted);
  }
  .line {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px 8px;
    margin-top: 2px;
  }
  .chip {
    height: 22px;
    padding: 0 8px;
    border-radius: 11px;
    display: inline-flex;
    align-items: center;
    font-size: 11px;
    font-weight: 700;
    background: var(--chip);
    color: var(--text-2);
  }
  .chip.ok {
    background: var(--ok-bg);
    color: var(--ok);
  }
  .chip.bad {
    background: var(--bad-bg);
    color: var(--danger-link);
  }
  .st {
    font-size: 13px;
    color: var(--text-2);
  }
  .btns {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    margin-top: 6px;
  }
  .q {
    margin: 8px 0;
    font-size: 15px;
    line-height: 1.5;
  }
  .sbtns {
    display: flex;
    gap: 12px;
    margin-top: 16px;
  }
  .sbtns > * {
    flex: 1;
  }
  .b {
    width: auto;
    height: 44px;
    padding: 0 16px;
    font-size: 14px;
    display: inline-flex;
    align-items: center;
  }
</style>
