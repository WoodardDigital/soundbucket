<script lang="ts">
import type { GenreSummary } from "@soundbucket/api";
import { api } from "../api/client";
import { session } from "../auth/session.svelte";
import { albumCount, coverColors, songCount } from "../format";

let { libraryId = null }: { libraryId?: string | null } = $props();

const offline = $derived(session.offline);

let genres = $state<GenreSummary[]>([]);
let loading = $state(false);
let error = $state<string | null>(null);
let token = 0;

async function load(): Promise<void> {
  const mine = ++token;
  loading = true;
  error = null;
  try {
    const r = await api.genres(libraryId ? { library: libraryId } : {});
    if (mine !== token) return;
    genres = r.genres;
  } catch {
    if (mine !== token) return;
    error = "Couldn't load genres.";
  } finally {
    if (mine === token) loading = false;
  }
}

$effect(() => {
  void libraryId;
  if (offline) {
    token++;
    loading = false;
    return;
  }
  void load();
});

const empty = $derived(!offline && !loading && !error && genres.length === 0);
</script>

{#if offline}
  <p class="empty">Genres need a connection.</p>
{:else if empty}
  <p class="empty">No genres yet. They come from the genre tags in your music files.</p>
{:else}
  <ul>
    {#each genres as g (g.id)}
      {@const c = coverColors(g.name)}
      <li>
        <a href={`/music/genres/${g.id}`} class="tile" style="border-left-color: {c.bg}">
          <span class="t">{g.name}</span>
          <span class="s">{albumCount(g.albumCount)} · {songCount(g.trackCount)}</span>
        </a>
      </li>
    {/each}
  </ul>
{/if}
{#if error}
  <div class="alert" role="alert">{error}</div>
  <button class="btn-secondary retry" onclick={() => void load()}>Try again</button>
{/if}
{#if loading}<p class="loading" aria-busy="true">Loading…</p>{/if}

<style>
  ul {
    list-style: none;
    margin: 0;
    padding: 12px 16px 0;
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 10px;
  }
  .tile {
    display: flex;
    flex-direction: column;
    justify-content: center;
    gap: 3px;
    min-height: 64px;
    padding: 10px 14px;
    border-radius: 10px;
    border-left: 6px solid transparent;
    background: var(--chip);
    min-width: 0;
  }
  .t {
    font-size: 14px;
    font-weight: 600;
    color: var(--text);
    overflow-wrap: anywhere;
  }
  .s {
    font-size: 12px;
    color: var(--muted);
  }
  .tile:focus-visible {
    outline: 2px solid var(--accent);
  }
  @media (min-width: 700px) {
    ul {
      grid-template-columns: repeat(auto-fill, minmax(200px, 1fr));
    }
  }
  .empty,
  .loading {
    margin: 40px 16px;
    text-align: center;
    font-size: 14px;
    color: var(--muted);
  }
  .alert,
  .retry {
    margin: 12px 16px 0;
  }
</style>
