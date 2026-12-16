<script lang="ts">
import type { ItemSummary, ItemsQuery } from "@soundbucket/api";
import { untrack } from "svelte";
import { ApiError, api } from "$lib/api/client";
import { session } from "$lib/auth/session.svelte";
import { authorsLine } from "$lib/format";
import { downloads } from "$lib/offline/downloads.svelte";
import { progressStore } from "$lib/progress.svelte";
import { groupBySeries } from "$lib/series";
import { isSermonLibrary } from "$lib/sermons";
import BookCard from "$lib/ui/BookCard.svelte";
import BookRow from "$lib/ui/BookRow.svelte";
import Chip from "$lib/ui/Chip.svelte";
import Icon from "$lib/ui/Icon.svelte";

type Status = "all" | "inprogress" | "notstarted" | "finished" | "downloaded";
type SortKey = "added" | "title" | "author" | "progress";
type View = "grid" | "series";

const VIEW_KEY = "sb.books.view";
function savedView(): View {
  try {
    return localStorage.getItem(VIEW_KEY) === "series" ? "series" : "grid";
  } catch {
    return "grid";
  }
}

const PAGE = 50;
const CHIPS: { id: Status; label: string }[] = [
  { id: "all", label: "All" },
  { id: "inprogress", label: "In progress" },
  { id: "notstarted", label: "Not started" },
  { id: "finished", label: "Finished" },
  { id: "downloaded", label: "Downloaded" },
];
const SORTS: { id: SortKey; label: string }[] = [
  { id: "added", label: "Recently added" },
  { id: "title", label: "Title" },
  { id: "author", label: "Author" },
  { id: "progress", label: "Progress" },
];

let qInput = $state("");
let q = $state("");
let sort = $state<SortKey>("added");
/** `?status=` (a pinned Home view such as "Books in progress") sets the starting chip. */
function initialStatus(): Status {
  try {
    const v = new URLSearchParams(location.search).get("status");
    return v === "inprogress" || v === "notstarted" || v === "finished" ? v : "all";
  } catch {
    return "all";
  }
}
let status = $state<Status>(initialStatus());
let view = $state<View>(savedView());
let libraryId = $state<string | null>(session.defaultLibrary("book"));
let libOpen = $state(false);

let items = $state<ItemSummary[]>([]);
let total = $state(0);
let loading = $state(false);
let error = $state<string | null>(null);
let sentinel = $state<HTMLElement | null>(null);
let ctl: AbortController | null = null;

const libs = $derived(session.bookLibraries);
const currentLib = $derived(libs.find((l) => l.id === libraryId) ?? null);
const local = $derived(status === "downloaded" || session.offline);

// Debounce the search box.
$effect(() => {
  const v = qInput.trim();
  const t = setTimeout(() => {
    q = v;
  }, 250);
  return () => clearTimeout(t);
});

function query(offset: number): Partial<ItemsQuery> {
  const out: Partial<ItemsQuery> = { limit: view === "series" ? 200 : PAGE, offset };
  if (q) out.q = q;
  if (libraryId) out.library = libraryId;
  if (status === "inprogress" || status === "notstarted" || status === "finished") {
    out.status = status;
  }
  out.sort = sort;
  out.order = sort === "added" || sort === "progress" ? "desc" : "asc";
  return out;
}

async function fetchPage(offset: number): Promise<void> {
  ctl?.abort();
  const mine = new AbortController();
  ctl = mine;
  loading = true;
  error = null;
  try {
    const r = await api.items(query(offset), mine.signal);
    if (mine.signal.aborted) return;
    progressStore.applySummaries(r.items);
    items = offset === 0 ? r.items : [...items, ...r.items];
    total = r.total;
  } catch (err) {
    if (mine.signal.aborted || (err instanceof DOMException && err.name === "AbortError")) return;
    error =
      err instanceof ApiError && err.isNetwork ? "Can't reach the server." : "Couldn't load books.";
  } finally {
    if (ctl === mine) loading = false;
  }
}

// Refetch from the top whenever the query changes (or we come back online).
$effect(() => {
  void [q, sort, status, libraryId, session.offline];
  untrack(() => {
    if (local) {
      ctl?.abort();
      loading = false;
      error = null;
      return;
    }
    items = [];
    total = 0;
    void fetchPage(0);
  });
  return () => ctl?.abort();
});

function pctOf(b: ItemSummary): number {
  return progressStore.percent(b.id, b.progress);
}
function isFinished(b: ItemSummary): boolean {
  return progressStore.get(b.id)?.isFinished ?? b.progress?.isFinished ?? false;
}

// Downloaded chip / offline: filter the stored snapshots client-side.
const localItems = $derived.by(() => {
  if (!local) return [];
  const needle = q.toLowerCase();
  // Sermons have their own section: their downloads are not books.
  let list = downloads.completed
    .map((r) => r.detail as ItemSummary)
    .filter((b) => !isSermonLibrary(b.libraryId));
  if (needle) {
    list = list.filter(
      (b) =>
        b.title.toLowerCase().includes(needle) ||
        authorsLine(b.authors).toLowerCase().includes(needle),
    );
  }
  if (status === "inprogress") list = list.filter((b) => pctOf(b) > 0 && !isFinished(b));
  if (status === "notstarted") list = list.filter((b) => pctOf(b) === 0 && !isFinished(b));
  if (status === "finished") list = list.filter(isFinished);
  const by: Record<SortKey, (a: ItemSummary, b: ItemSummary) => number> = {
    added: (a, b) => b.addedAt - a.addedAt,
    title: (a, b) => a.title.localeCompare(b.title),
    author: (a, b) => authorsLine(a.authors).localeCompare(authorsLine(b.authors)),
    progress: (a, b) => pctOf(b) - pctOf(a),
  };
  return [...list].sort(by[sort]);
});

const shown = $derived(local ? localItems : items);
const empty = $derived(shown.length === 0 && !loading && !error);

// Infinite scroll.
$effect(() => {
  if (!sentinel || typeof IntersectionObserver === "undefined") return;
  const io = new IntersectionObserver(
    (entries) => {
      if (entries.some((e) => e.isIntersecting)) more();
    },
    { rootMargin: "400px" },
  );
  io.observe(sentinel);
  return () => io.disconnect();
});

// The series view needs every book to group them, so keep loading pages while it is on.
$effect(() => {
  if (view === "series" && !local && !loading && !error && items.length > 0) more();
});

function setView(v: View): void {
  view = v;
  try {
    localStorage.setItem(VIEW_KEY, v);
  } catch {
    // storage unavailable: the choice just doesn't persist
  }
}

const groups = $derived(view === "series" ? groupBySeries(shown) : []);

function more(): void {
  if (local || loading || error || items.length === 0 || items.length >= total) return;
  void fetchPage(items.length);
}

function pickLib(id: string | null): void {
  libraryId = id;
  libOpen = false;
}
</script>

<svelte:head><title>Books · SoundBucket</title></svelte:head>

<div class="books">
  <header>
    <h1 class="page-title">Books</h1>
    {#if libs.length > 1}
      <div class="lib">
        <button
          class="libbtn"
          aria-label={`Switch library, current: ${currentLib?.name ?? "All libraries"}`}
          aria-expanded={libOpen}
          aria-haspopup="menu"
          onclick={() => (libOpen = !libOpen)}
        >
          {currentLib?.name ?? "All libraries"}<Icon name="down" size={18} />
        </button>
        {#if libOpen}
          <div class="menu" role="menu" aria-label="Book libraries">
            <button role="menuitem" onclick={() => pickLib(null)}>All libraries</button>
            {#each libs as l (l.id)}
              <button role="menuitem" onclick={() => pickLib(l.id)}>
                {l.name}{#if l.id === libraryId}<Icon name="check" size={18} />{/if}
              </button>
            {/each}
          </div>
        {/if}
      </div>
    {/if}
  </header>

  <div class="search">
    <label class="sr-only" for="book-search">Search books</label>
    <Icon name="search" size={18} />
    <input id="book-search" type="search" placeholder="Search title or author" bind:value={qInput} />
  </div>

  <div class="sortrow">
    <div class="sortsel">
      <label for="book-sort">Sort</label>
      <select id="book-sort" bind:value={sort}>
        {#each SORTS as s (s.id)}<option value={s.id}>{s.label}</option>{/each}
      </select>
    </div>
    <div class="seg" role="group" aria-label="View">
      <button
        aria-label="Grid view"
        aria-pressed={view === "grid"}
        class:on={view === "grid"}
        onclick={() => setView("grid")}><Icon name="grid" size={18} /></button
      >
      <button
        aria-label="Series view"
        aria-pressed={view === "series"}
        class:on={view === "series"}
        onclick={() => setView("series")}><Icon name="rows" size={18} /></button
      >
    </div>
  </div>

  <div class="chips scroll" role="group" aria-label="Filter by status">
    {#each CHIPS as c (c.id)}
      <Chip label={c.label} pressed={status === c.id} onclick={() => (status = c.id)} />
    {/each}
  </div>

  {#if error}
    <div class="alert" role="alert"><Icon name="alert" size={20} />{error}</div>
    <button class="btn-secondary retry" onclick={() => fetchPage(0)}>Try again</button>
  {:else if empty}
    <p class="empty">No books match. Try another filter or search.</p>
  {:else if view === "series"}
    {#each groups as g (g.name)}
      <h2 class="section-title gname">{g.name}</h2>
      <ul class="rows">
        {#each g.items as b (b.id)}
          <li><BookRow item={b} /></li>
        {/each}
      </ul>
    {/each}
  {:else}
    <div class="grid">
      {#each shown as b (b.id)}
        <BookCard item={b} />
      {/each}
    </div>
  {/if}
  {#if loading}<p class="loading" aria-busy="true">Loading…</p>{/if}
  <div bind:this={sentinel} class="sentinel" aria-hidden="true"></div>
</div>

<style>
  .books {
    padding: 20px 16px 24px;
  }
  header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
  }
  .lib {
    position: relative;
  }
  .libbtn {
    height: 44px;
    padding: 0 8px 0 14px;
    border-radius: 22px;
    background: var(--chip);
    display: flex;
    align-items: center;
    gap: 4px;
    font-size: 13px;
    font-weight: 600;
  }
  .menu {
    position: absolute;
    right: 0;
    top: 48px;
    z-index: 5;
    min-width: 200px;
    background: var(--surface-2);
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 4px 0;
  }
  .menu button {
    width: 100%;
    min-height: 48px;
    padding: 0 14px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    font-size: 14px;
    font-weight: 600;
    text-align: left;
  }
  .search {
    margin-top: 12px;
    height: 48px;
    border-radius: 24px;
    background: var(--chip);
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 0 14px;
    color: var(--muted);
  }
  .search input {
    flex: 1;
    min-width: 0;
    height: 44px;
    background: none;
    border: 0;
    color: var(--text);
    font-size: 16px;
  }
  .search:focus-within {
    outline: 2px solid var(--accent);
  }
  .sortrow {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    margin-top: 10px;
    font-size: 12px;
    color: var(--muted);
  }
  .sortsel {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .seg {
    display: flex;
    background: var(--chip);
    border-radius: 8px;
    padding: 2px;
  }
  .seg button {
    width: 48px;
    height: 44px;
    border-radius: 6px;
    display: flex;
    align-items: center;
    justify-content: center;
    color: var(--muted);
  }
  .seg button.on {
    background: var(--border);
    color: var(--text);
  }
  .seg button:focus-visible {
    outline: 2px solid var(--accent);
  }
  .gname {
    margin: 22px 0 6px;
  }
  .rows {
    list-style: none;
    margin: 0 -16px;
    padding: 0;
  }
  select {
    height: 48px;
    padding: 0 12px;
    border-radius: 8px;
    background: var(--chip);
    color: var(--text);
    border: 0;
    font-size: 13px;
    font-weight: 600;
  }
  select:focus-visible {
    outline: 2px solid var(--accent);
  }
  .chips {
    display: flex;
    gap: 8px;
    padding: 10px 0 4px;
    overflow-x: auto;
  }
  .grid {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 20px 14px;
    padding-top: 14px;
  }
  @media (min-width: 560px) {
    .grid {
      grid-template-columns: repeat(3, minmax(0, 1fr));
    }
  }
  @media (min-width: 700px) {
    .grid {
      grid-template-columns: repeat(auto-fill, minmax(176px, 1fr));
      gap: 24px 18px;
    }
  }
  @media (min-width: 1100px) {
    .rows {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      column-gap: 8px;
    }
  }
  .empty,
  .loading {
    margin: 40px 0;
    text-align: center;
    font-size: 14px;
    color: var(--muted);
  }
  .loading {
    margin: 16px 0;
  }
  .retry {
    margin-top: 12px;
  }
  .sentinel {
    height: 1px;
  }
</style>
