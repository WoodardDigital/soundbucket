<script lang="ts">
import type { ItemSummary } from "@soundbucket/api";
import { onMount, untrack } from "svelte";
import { ApiError, api } from "$lib/api/client";
import { session } from "$lib/auth/session.svelte";
import { progressStore } from "$lib/progress.svelte";
import { groupByPreacher } from "$lib/sermons";
import Icon from "$lib/ui/Icon.svelte";
import SermonRow from "$lib/ui/SermonRow.svelte";

const PAGE = 200;

let qInput = $state("");
let q = $state("");
let items = $state<ItemSummary[]>([]);
let loading = $state(false);
let error = $state<string | null>(null);
let loaded = $state(false);
let ctl: AbortController | null = null;

const groups = $derived(groupByPreacher(items));
const empty = $derived(loaded && items.length === 0 && !loading && !error);

// Debounce the search box.
$effect(() => {
  const v = qInput.trim();
  const t = setTimeout(() => {
    q = v;
  }, 250);
  return () => clearTimeout(t);
});

/** Every message is needed to group by preacher, so load all pages of the (filtered) list. */
async function loadAll(): Promise<void> {
  ctl?.abort();
  const mine = new AbortController();
  ctl = mine;
  loading = true;
  error = null;
  try {
    let offset = 0;
    const all: ItemSummary[] = [];
    for (;;) {
      const r = await api.items(
        { layout: "sermons", limit: PAGE, offset, ...(q ? { q } : {}) },
        mine.signal,
      );
      if (mine.signal.aborted) return;
      progressStore.applySummaries(r.items);
      all.push(...r.items);
      offset += r.items.length;
      if (r.items.length === 0 || offset >= r.total) break;
    }
    items = all;
    loaded = true;
  } catch (err) {
    if (mine.signal.aborted || (err instanceof DOMException && err.name === "AbortError")) return;
    error =
      err instanceof ApiError && err.isNetwork
        ? "Can't reach the server."
        : "Couldn't load sermons.";
  } finally {
    if (ctl === mine) loading = false;
  }
}

$effect(() => {
  void [q, session.offline];
  untrack(() => void loadAll());
  return () => ctl?.abort();
});

onMount(() => () => ctl?.abort());
</script>

<svelte:head><title>Sermons · SoundBucket</title></svelte:head>

<div class="sermons">
  <header><h1 class="page-title">Sermons</h1></header>

  <div class="search">
    <label class="sr-only" for="sermon-search">Search sermons</label>
    <Icon name="search" size={18} />
    <input
      id="sermon-search"
      type="search"
      placeholder="Search title or preacher"
      bind:value={qInput}
    />
  </div>

  {#if error}
    <div class="alert" role="alert"><Icon name="alert" size={20} />{error}</div>
    <button class="btn-secondary retry" onclick={() => loadAll()}>Try again</button>
  {:else if empty}
    <p class="empty">No sermons match. Try another search.</p>
  {:else}
    {#each groups as g (g.name)}
      <h2 class="section-title gname">{g.name}</h2>
      <ul class="rows">
        {#each g.items as b (b.id)}
          <li><SermonRow item={b} /></li>
        {/each}
      </ul>
    {/each}
  {/if}
  {#if loading}<p class="loading" aria-busy="true">Loading…</p>{/if}
</div>

<style>
  .sermons { padding: 20px 16px 24px; }
  .search { margin-top: 12px; height: 48px; border-radius: 24px; background: var(--chip); display: flex; align-items: center; gap: 8px; padding: 0 14px; color: var(--muted); }
  .search input { flex: 1; min-width: 0; height: 44px; background: none; border: 0; color: var(--text); font-size: 16px; }
  .search:focus-within { outline: 2px solid var(--accent); }
  .gname { margin: 22px 0 6px; }
  .rows { list-style: none; margin: 0 -16px; padding: 0; }
  @media (min-width: 1100px) {
    .rows { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); column-gap: 8px; }
  }
  .empty, .loading { margin: 40px 0; text-align: center; font-size: 14px; color: var(--muted); }
  .loading { margin: 16px 0; }
  .retry { margin-top: 12px; }
</style>
