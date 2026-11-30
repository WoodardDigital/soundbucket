<script lang="ts">
import type { RequestSearchResult } from "@soundbucket/api";
import { untrack } from "svelte";
import { goto } from "$app/navigation";
import { page } from "$app/state";
import { ApiError, api } from "$lib/api/client";
import { session } from "$lib/auth/session.svelte";
import ConfirmSheet from "$lib/requests/ConfirmSheet.svelte";
import RequestCover from "$lib/requests/RequestCover.svelte";
import { cardState, chipLabel, metaLine, requestError } from "$lib/requests/status";
import { requestsStore } from "$lib/requests/store.svelte";
import { requestSearches } from "$lib/search-cache";
import Icon from "$lib/ui/Icon.svelte";
import { toast } from "$lib/ui/toast.svelte";

// Same sticky-query pattern as Search: ?q= holds the settled query (replace, no scroll reset) and the
// last results per term are kept so Back shows them at once.
const urlQuery = $derived(page.url.searchParams.get("q") ?? "");
let qInput = $state(untrack(() => urlQuery));
let q = $state(untrack(() => urlQuery.trim()));
const startEmpty = untrack(() => !urlQuery.trim());
const scope = $derived(session.userId ?? "");

$effect(() => {
  const v = urlQuery;
  untrack(() => {
    if (v.trim() !== qInput.trim()) {
      qInput = v;
      q = v.trim();
    }
  });
});

$effect(() => {
  const term = q;
  untrack(() => {
    if (term === urlQuery.trim()) return;
    const url = new URL(page.url.href);
    if (term) url.searchParams.set("q", term);
    else url.searchParams.delete("q");
    Promise.resolve()
      .then(() => goto(url, { replace: true, reset: false }))
      .catch(() => {
        // the router is not ready yet; the next change writes it
      });
  });
});

$effect(() => {
  const v = qInput.trim();
  const t = setTimeout(() => {
    q = v;
  }, 350);
  return () => clearTimeout(t);
});

$effect(() => {
  untrack(() => void requestsStore.load());
});

let results = $state<RequestSearchResult[]>([]);
let loading = $state(false);
let error = $state<string | null>(null);
let ctl: AbortController | null = null;

const allowed = $derived(requestsStore.canRequest);
const known = $derived(requestsStore.config !== null);

$effect(() => {
  const term = q;
  ctl?.abort();
  if (term.length < 2 || !allowed || session.offline) {
    results = [];
    loading = false;
    error = null;
    return;
  }
  const mine = new AbortController();
  ctl = mine;
  const cached = untrack(() => requestSearches.get(scope, term));
  if (cached) results = cached;
  loading = true;
  error = null;
  api
    .requestSearch(term, mine.signal)
    .then((r) => {
      if (mine.signal.aborted) return;
      results = r.results;
      requestSearches.set(scope, term, r.results);
    })
    .catch((err) => {
      if (mine.signal.aborted || (err instanceof DOMException && err.name === "AbortError")) return;
      if (cached) return;
      results = [];
      error = requestError(err);
    })
    .finally(() => {
      if (ctl === mine) loading = false;
    });
  return () => mine.abort();
});

// ---- the confirm sheet ----
let picked = $state<RequestSearchResult | null>(null);
let busy = $state(false);
let sheetError = $state<string | null>(null);
const mode = $derived(requestsStore.config?.mode ?? "auto");

function ask(r: RequestSearchResult): void {
  picked = r;
  sheetError = null;
}

function patch(mbid: string, change: Partial<RequestSearchResult>): void {
  results = results.map((x) => (x.mbid === mbid ? { ...x, ...change } : x));
  requestSearches.set(scope, q, results);
}

async function confirm(): Promise<void> {
  const r = picked;
  if (!r || busy) return;
  busy = true;
  sheetError = null;
  try {
    const res = await api.createRequest(r.mbid);
    patch(r.mbid, { request: { id: res.request.id, status: res.request.status } });
    if (!res.joined) requestsStore.used();
    toast.show(
      res.joined
        ? "Someone already asked for this. You'll see it here too."
        : res.request.status === "pending_approval"
          ? "Asked. Your admin will take a look."
          : "Requested. We'll fetch it for you.",
    );
    picked = null;
  } catch (err) {
    if (err instanceof ApiError && err.code === "already_in_library" && err.itemId) {
      patch(r.mbid, { inLibrary: err.itemId });
      picked = null;
      toast.show("That album is already in your library.");
    } else {
      sheetError = requestError(err);
      if (err instanceof ApiError && err.code === "request_quota") void requestsStore.load(true);
    }
  } finally {
    busy = false;
  }
}

function back(): void {
  if (history.length > 1) history.back();
  else void goto("/music");
}
</script>

<svelte:head><title>Request an album · SoundBucket</title></svelte:head>

<div class="wrap">
  <div class="bar">
    <button class="backbtn" aria-label="Back" onclick={back}><Icon name="back" /></button>
    <div class="field">
      <Icon name="search" size={18} />
      <label class="sr-only" for="request-input">Search for an album to request</label>
      <!-- svelte-ignore a11y_autofocus -->
      <input
        id="request-input"
        type="search"
        placeholder="Album or artist"
        autocomplete="off"
        autofocus={startEmpty}
        bind:value={qInput}
      />
    </div>
  </div>

  {#if known && !allowed}
    <p class="hint" role="status">Album requests aren't available for your account.</p>
  {:else if session.offline}
    <p class="hint" role="status">You're offline. Requests need a connection.</p>
  {:else if error}
    <div class="alert" role="alert"><Icon name="alert" size={20} />{error}</div>
  {:else if q.length < 2}
    <h1 class="page-title head">Request an album</h1>
    <p class="hint">Can't find an album in your library? Search for it here and ask for it.</p>
  {:else if loading && results.length === 0}
    <p class="hint" aria-busy="true">Searching…</p>
  {:else if results.length === 0}
    <p class="hint">No albums found for "{q}".</p>
  {:else}
    <ul class="list" aria-label="Albums you can request">
      {#each results as r (r.mbid)}
        {@const st = cardState(r)}
        <li class="card">
          <div class="art"><RequestCover src={r.cover} title={r.title} /></div>
          <div class="txt">
            <span class="t">{r.title}</span>
            <span class="s">{metaLine(r)}</span>
          </div>
          <div class="act">
            {#if st.kind === "library"}
              <a class="pill" href={`/music/albums/${st.itemId}`}>In your library</a>
            {:else if st.kind === "requested"}
              <a class="pill soft" href="/music/requests">
                Requested · {chipLabel(st.status)}
              </a>
            {:else}
              <button class="pill go" onclick={() => ask(r)}>
                {mode === "approval" ? "Ask for it" : "Request"}
              </button>
            {/if}
          </div>
        </li>
      {/each}
    </ul>
  {/if}
</div>

<ConfirmSheet
  open={picked !== null}
  title={picked?.title ?? ""}
  artist={picked?.artist ?? ""}
  {mode}
  remaining={requestsStore.config?.remainingToday ?? null}
  {busy}
  error={sheetError}
  onconfirm={() => void confirm()}
  onclose={() => (picked = null)}
/>

<style>
  .wrap {
    padding: 8px 0 24px;
  }
  .bar {
    display: flex;
    align-items: center;
    gap: 4px;
    padding: 0 16px 0 8px;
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
  .field {
    flex: 1;
    min-width: 0;
    height: 48px;
    border-radius: 24px;
    background: var(--chip);
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 0 14px;
    color: var(--muted);
  }
  .field input {
    flex: 1;
    min-width: 0;
    height: 44px;
    background: none;
    border: 0;
    color: var(--text);
    font-size: 16px;
  }
  .field:focus-within {
    outline: 2px solid var(--accent);
  }
  .head {
    margin: 20px 16px 0;
    font-size: 22px;
  }
  .alert {
    margin: 16px;
  }
  .hint {
    margin: 16px 16px 32px;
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
    align-items: center;
    gap: 12px;
    min-height: 72px;
    padding: 8px 16px;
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
    gap: 2px;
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
  .act {
    flex: none;
  }
  .pill {
    min-height: 44px;
    padding: 0 14px;
    border-radius: 22px;
    display: inline-flex;
    align-items: center;
    background: var(--chip);
    font-size: 13px;
    font-weight: 700;
  }
  .pill.go {
    background: var(--accent);
    color: var(--on-accent);
  }
  .pill.soft {
    color: var(--muted);
  }
</style>
