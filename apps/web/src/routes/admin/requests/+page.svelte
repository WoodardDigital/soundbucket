<script lang="ts">
import type { MusicRequestStatus, MusicRequestView } from "@soundbucket/api";
import { onMount } from "svelte";
import { goto } from "$app/navigation";
import { api } from "$lib/api/client";
import { longpress } from "$lib/music/longpress";
import SelectButton from "$lib/music/SelectButton.svelte";
import SelectionBar from "$lib/music/SelectionBar.svelte";
import SelectMark from "$lib/music/SelectMark.svelte";
import { Selection } from "$lib/music/selection.svelte";
import RequestCover from "$lib/requests/RequestCover.svelte";
import {
  ageText,
  chipLabel,
  metaLine,
  requestError,
  sentToLidarr,
  statusLine,
} from "$lib/requests/status";
import { requestsStore } from "$lib/requests/store.svelte";
import Icon from "$lib/ui/Icon.svelte";
import Sheet from "$lib/ui/Sheet.svelte";
import { toast } from "$lib/ui/toast.svelte";

type Tab = "waiting" | "progress" | "problems" | "done";
const TABS: { id: Tab; label: string; statuses: MusicRequestStatus[] }[] = [
  { id: "waiting", label: "Waiting for approval", statuses: ["pending_approval"] },
  { id: "progress", label: "In progress", statuses: ["sent", "downloading", "imported"] },
  { id: "problems", label: "Problems", statuses: ["stalled", "failed"] },
  { id: "done", label: "Done", statuses: ["available", "rejected", "cancelled"] },
];
const PAGE = 50;

let tab = $state<Tab>("waiting");
let rows = $state<MusicRequestView[]>([]);
/** Next-page cursor per status of the open tab. */
let cursors = $state<Record<string, string | null>>({});
let loaded = $state(false);
let error = $state<string | null>(null);
let more = $state(false);
let busyId = $state<string | null>(null);

const current = $derived(TABS.find((t) => t.id === tab) ?? (TABS[0] as (typeof TABS)[number]));
const hasMore = $derived(Object.values(cursors).some((c) => c));
const sel = new Selection(50);
const order = $derived(rows.map((r) => r.id));
let bulkBusy = $state(false);

// reject sheet
let rejecting = $state<MusicRequestView | null>(null);
let reason = $state("");
// cancel confirmation for a request Lidarr already knows about
let cancelling = $state<MusicRequestView | null>(null);
// delete confirmation (any status)
let deleting = $state<MusicRequestView | null>(null);

function newest(a: MusicRequestView, b: MusicRequestView): number {
  return b.createdAt - a.createdAt || (a.id < b.id ? 1 : -1);
}

async function load(t: Tab = tab, quiet = false): Promise<void> {
  if (!quiet) {
    error = null;
    loaded = false;
  }
  try {
    const statuses = (TABS.find((x) => x.id === t) ?? current).statuses;
    const parts = await Promise.all(statuses.map((s) => api.requests({ status: s, limit: PAGE })));
    if (t !== tab) return;
    rows = parts.flatMap((p) => p.requests).sort(newest);
    cursors = Object.fromEntries(statuses.map((s, i) => [s, parts[i]?.nextCursor ?? null]));
    sel.retain(rows.map((r) => r.id));
    if (t === "waiting") {
      requestsStore.pendingCount = rows.length;
      requestsStore.pendingMore = hasMore;
    }
  } catch (err) {
    error = requestError(err);
  } finally {
    loaded = true;
  }
}

async function loadMore(): Promise<void> {
  if (more) return;
  more = true;
  try {
    const todo = Object.entries(cursors).filter(([, c]) => c) as [MusicRequestStatus, string][];
    const parts = await Promise.all(
      todo.map(([s, c]) => api.requests({ status: s, limit: PAGE, cursor: c })),
    );
    rows = [...rows, ...parts.flatMap((p) => p.requests)].sort(newest);
    const next = { ...cursors };
    todo.forEach(([s], i) => {
      next[s] = parts[i]?.nextCursor ?? null;
    });
    cursors = next;
  } catch (err) {
    toast.show(requestError(err));
  } finally {
    more = false;
  }
}

function pickTab(t: Tab): void {
  if (t === tab) return;
  tab = t;
  sel.exit();
  void load(t);
}

onMount(() => {
  void requestsStore.load().then(() => {
    if (requestsStore.canApprove) void load();
    else loaded = true;
  });
});

function replace(next: MusicRequestView): void {
  rows = rows.map((r) => (r.id === next.id ? next : r));
}

function drop(id: string): void {
  rows = rows.filter((r) => r.id !== id);
  if (tab === "waiting") requestsStore.pendingCount = Math.max(0, requestsStore.pendingCount - 1);
}

async function approve(r: MusicRequestView): Promise<void> {
  if (busyId) return;
  busyId = r.id;
  try {
    await api.approveRequest(r.id);
    drop(r.id);
    toast.show(`Approved ${r.title}`);
  } catch (err) {
    toast.show(requestError(err));
  } finally {
    busyId = null;
  }
}

async function approveSelected(): Promise<void> {
  const picked = sel.pick(rows, (r) => r.id);
  if (picked.length === 0 || bulkBusy) return;
  bulkBusy = true;
  let ok = 0;
  let failed = 0;
  // One at a time: each approval talks to Lidarr, and a slow one should not pile up on the rest.
  for (const r of picked) {
    try {
      await api.approveRequest(r.id);
      ok += 1;
      drop(r.id);
    } catch {
      failed += 1;
    }
  }
  bulkBusy = false;
  const base = ok === 1 ? "Approved 1 request" : `Approved ${ok} requests`;
  toast.show(failed > 0 ? `${base} · ${failed} couldn't be approved` : base);
  sel.exit();
  if (failed > 0) void load(tab, true);
}

async function retry(r: MusicRequestView): Promise<void> {
  if (busyId) return;
  busyId = r.id;
  try {
    await api.retryRequest(r.id);
    drop(r.id);
    toast.show("Trying again");
  } catch (err) {
    toast.show(requestError(err));
  } finally {
    busyId = null;
  }
}

function startReject(r: MusicRequestView): void {
  rejecting = r;
  reason = "";
}

async function reject(): Promise<void> {
  const r = rejecting;
  if (!r || busyId) return;
  busyId = r.id;
  try {
    await api.rejectRequest(r.id, reason.trim() || undefined);
    drop(r.id);
    rejecting = null;
    toast.show("Request turned down");
  } catch (err) {
    toast.show(requestError(err));
  } finally {
    busyId = null;
  }
}

function startCancel(r: MusicRequestView): void {
  if (r.status === "pending_approval") void doCancel(r);
  else cancelling = r;
}

async function doCancel(r: MusicRequestView): Promise<void> {
  if (busyId) return;
  busyId = r.id;
  try {
    await api.cancelRequest(r.id);
    drop(r.id);
    cancelling = null;
    toast.show("Request cancelled");
  } catch (err) {
    toast.show(requestError(err));
  } finally {
    busyId = null;
  }
}

async function doDelete(r: MusicRequestView): Promise<void> {
  if (busyId) return;
  busyId = r.id;
  try {
    await api.deleteRequest(r.id);
    drop(r.id);
    deleting = null;
    toast.show("Request deleted");
  } catch (err) {
    toast.show(requestError(err));
  } finally {
    busyId = null;
  }
}

function tapRow(r: MusicRequestView, e: MouseEvent): void {
  if (sel.active) sel.click(order, r.id, e.shiftKey);
}

function tabKey(e: KeyboardEvent): void {
  const i = TABS.findIndex((t) => t.id === tab);
  let n = i;
  if (e.key === "ArrowRight") n = (i + 1) % TABS.length;
  else if (e.key === "ArrowLeft") n = (i + TABS.length - 1) % TABS.length;
  else return;
  e.preventDefault();
  const next = (TABS[n] as (typeof TABS)[number]).id;
  pickTab(next);
  document.getElementById(`rtab-${next}`)?.focus();
}

function back(): void {
  if (history.length > 1) history.back();
  else void goto("/library");
}

const EMPTY: Record<Tab, string> = {
  waiting: "Nothing is waiting for approval.",
  progress: "Nothing is being fetched right now.",
  problems: "No problems. Nice.",
  done: "Nothing here yet.",
};
</script>

<svelte:head><title>Album requests · SoundBucket</title></svelte:head>

<div class="wrap">
  <header>
    <button class="backbtn" aria-label="Back" onclick={back}><Icon name="back" /></button>
    <h1 class="page-title">Album requests</h1>
  </header>

  {#if requestsStore.config && !requestsStore.canApprove}
    <p class="hint" role="alert">Only admins can open this area.</p>
  {:else if !requestsStore.config && loaded}
    <p class="hint" role="alert">Couldn't load requests.</p>
  {:else}
    <div class="tabs" role="tablist" aria-label="Request lists">
      {#each TABS as t (t.id)}
        <button
          id={`rtab-${t.id}`}
          role="tab"
          aria-selected={tab === t.id}
          tabindex={tab === t.id ? 0 : -1}
          class:on={tab === t.id}
          onclick={() => pickTab(t.id)}
          onkeydown={tabKey}
        >
          {t.label}{#if t.id === "waiting" && requestsStore.pendingCount > 0}
            <span class="count" aria-label={`${requestsStore.pendingCount} waiting`}>{requestsStore.pendingCount}</span>
          {/if}
        </button>
      {/each}
    </div>

    {#if error}
      <div class="alert" role="alert"><Icon name="alert" size={20} />{error}</div>
      <div class="pad"><button class="btn-secondary" onclick={() => void load()}>Try again</button></div>
    {:else if !loaded}
      <p class="hint" aria-busy="true">Loading…</p>
    {:else if rows.length === 0}
      <p class="hint">{EMPTY[tab]}</p>
    {:else}
      {#if tab === "waiting"}
        <div class="subrow"><SelectButton sel={sel} label="Select to approve" /></div>
      {/if}
      <ul class="list" aria-label={current.label}>
        {#each rows as r (r.id)}
          {@const on = sel.has(r.id)}
          <li class="card" class:picked={sel.active && on} use:longpress={() => tab === "waiting" && !sel.active && sel.enter(r.id)}>
            {#if sel.active}
              <button class="pick" aria-pressed={on} aria-label={`Select ${r.title}`} onclick={(e) => tapRow(r, e)}>
                <SelectMark {on} />
              </button>
            {/if}
            <div class="art"><RequestCover src={r.cover} title={r.title} /></div>
            <div class="txt">
              <span class="t">{r.title}</span>
              <span class="s">{metaLine({ ...r, secondaryTypes: [] })}</span>
              <span class="s">
                {r.requester?.username ?? "Someone"} · {ageText(r.createdAt)}
              </span>
              <span class="line">
                <span class="chip">{chipLabel(r.status)}</span>
                <span class="st">{statusLine(r)}</span>
              </span>
              {#if r.error && (r.status === "failed" || r.status === "stalled")}
                <span class="s err">{r.error}</span>
              {/if}
              {#if !sel.active}
                <span class="btns">
                  {#if r.status === "pending_approval"}
                    <button class="btn-primary b" disabled={busyId === r.id} onclick={() => void approve(r)}>Approve</button>
                    <button class="btn-secondary b" disabled={busyId === r.id} onclick={() => startReject(r)}>Reject</button>
                    <button class="btn-secondary b" disabled={busyId === r.id} onclick={() => (deleting = r)}>Delete</button>
                  {:else if r.status === "failed" || r.status === "stalled"}
                    <button class="btn-primary b" disabled={busyId === r.id} onclick={() => void retry(r)}>
                      {r.status === "stalled" ? "Search again" : "Retry"}
                    </button>
                    <button class="btn-secondary b" disabled={busyId === r.id} onclick={() => startCancel(r)}>Cancel</button>
                    <button class="btn-secondary b" disabled={busyId === r.id} onclick={() => (deleting = r)}>Delete</button>
                  {:else if r.status === "sent" || r.status === "downloading" || r.status === "imported"}
                    <button class="btn-secondary b" disabled={busyId === r.id} onclick={() => startCancel(r)}>Cancel</button>
                    <button class="btn-secondary b" disabled={busyId === r.id} onclick={() => (deleting = r)}>Delete</button>
                  {:else if r.status === "available" && r.itemId}
                    <a class="btn-secondary b" href={`/music/albums/${r.itemId}`}>Open album</a>
                    <button class="btn-secondary b" disabled={busyId === r.id} onclick={() => (deleting = r)}>Delete</button>
                  {:else}
                    <button class="btn-secondary b" disabled={busyId === r.id} onclick={() => (deleting = r)}>Delete</button>
                  {/if}
                </span>
              {/if}
            </div>
          </li>
        {/each}
      </ul>
      {#if hasMore}
        <div class="pad">
          <button class="btn-secondary" disabled={more} onclick={() => void loadMore()}>Show more</button>
        </div>
      {/if}
    {/if}
  {/if}
</div>

<SelectionBar
  {sel}
  noun="request"
  ids={order}
  disabled={bulkBusy}
  actionLabel={(n) => (bulkBusy ? "Approving…" : `Approve ${n}`)}
  onadd={() => void approveSelected()}
/>

<Sheet open={rejecting !== null} title="Turn down this request?" onclose={() => (rejecting = null)}>
  <p class="q">
    <strong>{rejecting?.title}</strong> by {rejecting?.artist}. You can tell them why (optional).
  </p>
  <label class="lbl" for="reject-reason">Reason</label>
  <input id="reject-reason" class="input" maxlength="200" autocomplete="off" bind:value={reason} />
  <div class="sbtns">
    <button class="btn-secondary" onclick={() => (rejecting = null)}>Back</button>
    <button class="btn-primary" disabled={busyId !== null} onclick={() => void reject()}>Reject</button>
  </div>
</Sheet>

<Sheet open={cancelling !== null} title="Cancel this request?" onclose={() => (cancelling = null)}>
  <p class="q">
    This stops tracking <strong>{cancelling?.title}</strong> here. It does not remove anything from
    Lidarr, so if it was already sent, Lidarr may still fetch it.
  </p>
  <div class="sbtns">
    <button class="btn-secondary" onclick={() => (cancelling = null)}>Keep it</button>
    <button class="btn-primary" disabled={busyId !== null} onclick={() => cancelling && void doCancel(cancelling)}>
      Cancel request
    </button>
  </div>
</Sheet>

<Sheet open={deleting !== null} title="Delete this request?" onclose={() => (deleting = null)}>
  {#if deleting && sentToLidarr(deleting.status)}
    <p class="q">
      This stops tracking <strong>{deleting.title}</strong> here and removes it from every list. It does
      not remove anything from Lidarr, so Lidarr may still fetch it.
    </p>
  {:else}
    <p class="q">
      <strong>{deleting?.title}</strong> will be removed from every list. This can't be undone.
    </p>
  {/if}
  <div class="sbtns">
    <button class="btn-secondary" onclick={() => (deleting = null)}>Keep it</button>
    <button class="btn-primary" disabled={busyId !== null} onclick={() => deleting && void doDelete(deleting)}>
      Delete request
    </button>
  </div>
</Sheet>

<style>
  .wrap {
    padding: 8px 0 24px;
  }
  @media (min-width: 700px) {
    .wrap {
      max-width: var(--col);
      margin: 0 auto;
    }
  }
  header {
    display: flex;
    align-items: center;
    gap: 4px;
    padding: 0 16px 0 8px;
  }
  header :global(.page-title) {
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
  .tabs {
    display: flex;
    margin: 4px 16px 0;
    border-bottom: 1px solid var(--border);
    overflow-x: auto;
  }
  .tabs button {
    flex: 1 0 auto;
    min-height: 44px;
    padding: 0 10px;
    font-size: 13px;
    font-weight: 700;
    color: var(--muted);
    border-bottom: 2px solid transparent;
    white-space: nowrap;
  }
  .tabs button.on {
    color: var(--text);
    border-bottom-color: var(--accent);
  }
  .count {
    margin-left: 4px;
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
  .subrow {
    display: flex;
    justify-content: flex-end;
    padding: 8px 16px 0;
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
  .card.picked {
    background: var(--surface);
  }
  .pick {
    width: 44px;
    height: 44px;
    flex: none;
    display: flex;
    align-items: center;
    justify-content: center;
  }
  .art {
    width: 56px;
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
  .s.err {
    color: var(--danger-text);
  }
  .line {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px 8px;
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
  .b {
    width: auto;
    height: 44px;
    padding: 0 16px;
    font-size: 14px;
    display: inline-flex;
    align-items: center;
  }
  .q {
    margin: 8px 0;
    font-size: 15px;
    line-height: 1.5;
  }
  .lbl {
    display: block;
    margin: 8px 0 6px;
    font-size: 13px;
    color: var(--muted);
  }
  .sbtns {
    display: flex;
    gap: 12px;
    margin-top: 16px;
  }
  .sbtns > * {
    flex: 1;
  }
</style>
