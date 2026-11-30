<script lang="ts">
import type { ContextTile, MusicHomeRow, TrackSummary } from "@soundbucket/api";
import { untrack } from "svelte";
import { api } from "../api/client";
import { session } from "../auth/session.svelte";
import { artistsLine } from "../format";
import Cover from "../ui/Cover.svelte";
import AlbumCard from "./AlbumCard.svelte";
import PlaylistTile from "./PlaylistTile.svelte";
import { playContextTile, playHomeTracks } from "./play";

/**
 * The Home rows from `GET /api/music/home`, in the order the server returns them, each a horizontal
 * scroller. Loaded once per visit. A failed or offline call, or an empty answer, renders nothing
 * (the grids below still work).
 */
const offline = $derived(session.offline);

let rows = $state<MusicHomeRow[]>([]);
let loading = $state(false);
let started = false;

async function load(signal: AbortSignal) {
  loading = true;
  try {
    const r = await api.musicHome(signal);
    if (!signal.aborted) rows = r.rows.filter((row) => row.items.length > 0);
  } catch {
    if (!signal.aborted) rows = [];
  } finally {
    if (!signal.aborted) loading = false;
  }
}

$effect(() => {
  if (offline || started) return;
  started = true;
  const ctrl = new AbortController();
  untrack(() => void load(ctrl.signal));
  return () => {
    ctrl.abort();
    started = false;
  };
});

function tileHref(t: ContextTile): string {
  if (t.kind === "album") return `/music/albums/${t.id}`;
  if (t.kind === "liked") return "/music/liked";
  return `/music/playlists/${t.id}`;
}

const tileSub = (t: ContextTile) =>
  t.kind === "album"
    ? "Album"
    : t.kind === "liked"
      ? "Playlist"
      : t.kind === "smart"
        ? "Smart playlist"
        : "Playlist";
</script>

{#if !offline && loading}
  <div class="skel" role="status" aria-label="Loading your music" aria-busy="true">
    <span class="sk-title"></span>
    <div class="scroller">
      {#each [1, 2, 3, 4, 5] as n (n)}
        <div class="item"><span class="sk-art"></span><span class="sk-line"></span></div>
      {/each}
    </div>
  </div>
{:else if !offline}
  {#each rows as row (row.id)}
    <section class="row" aria-labelledby="home-{row.id}">
      <div class="head">
        <h2 id="home-{row.id}" class="section-title">{row.title}</h2>
        {#if (row.id === "top_month" || row.id === "rediscover") && row.playAll}
          <button
            type="button"
            class="btn-secondary playall"
            aria-label="Play all: {row.title}"
            onclick={() => void playHomeTracks(row.id, row.title, row.items as TrackSummary[], null)}
          >
            Play all
          </button>
        {/if}
      </div>
      <ul class="scroller">
        {#if row.id === "recent"}
          {#each row.items as t (`${t.kind}:${t.id}`)}
            <li class="item">
              <button
                type="button"
                class="card"
                aria-label="Play {t.title}"
                onclick={() => void playContextTile(t)}
              >
                <span class="art">
                  {#if t.kind === "album"}
                    <Cover id={t.id} title={t.title} coverHash={t.coverHash} size="thumb" />
                  {:else}
                    <PlaylistTile
                      name={t.title}
                      liked={t.kind === "liked"}
                      coverAlbumId={t.coverAlbumId}
                      coverHash={t.coverHash}
                    />
                  {/if}
                </span>
                <span class="t">{t.title}</span>
                <span class="s">{tileSub(t)}</span>
              </button>
            </li>
          {/each}
        {:else if row.id === "jump_back" || row.id === "added"}
          {#each row.items as a (a.id)}
            <li class="item"><AlbumCard album={a} /></li>
          {/each}
        {:else}
          {#each row.items as t (t.id)}
            <li class="item">
              <button
                type="button"
                class="card"
                aria-label="Play {t.title}"
                onclick={() => void playHomeTracks(row.id, row.title, row.items, t.id)}
              >
                <span class="art">
                  <Cover id={t.albumId} title={t.albumTitle} coverHash={t.coverHash} size="thumb" />
                </span>
                <span class="t">{t.title}</span>
                <span class="s">{artistsLine(t.artists)}</span>
              </button>
            </li>
          {/each}
        {/if}
      </ul>
    </section>
  {/each}
{/if}

<style>
  .row,
  .skel {
    padding-top: 4px;
  }
  .head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    margin: 16px 16px 0;
  }
  .playall {
    height: 36px;
    padding: 0 16px;
    font-size: 13px;
    flex: none;
  }
  .scroller {
    display: flex;
    gap: 14px;
    margin: 0;
    padding: 12px 16px 4px;
    list-style: none;
    overflow-x: auto;
    scroll-snap-type: x proximity;
    scrollbar-width: none;
  }
  .scroller::-webkit-scrollbar {
    display: none;
  }
  .item {
    flex: none;
    width: 140px;
    scroll-snap-align: start;
    display: flex;
    flex-direction: column;
    gap: 8px;
    min-width: 0;
  }
  @media (min-width: 700px) {
    .item {
      width: 164px;
    }
  }
  .card {
    display: flex;
    flex-direction: column;
    gap: 8px;
    min-width: 0;
    text-align: left;
    color: inherit;
  }
  .art {
    display: block;
  }
  .t {
    font-size: 13px;
    font-weight: 600;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .s {
    font-size: 12px;
    color: var(--muted);
    margin-top: -4px;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .sk-title {
    display: block;
    width: 160px;
    height: 20px;
    margin: 16px 16px 0;
    border-radius: 6px;
    background: var(--chip);
  }
  .sk-art {
    display: block;
    aspect-ratio: 1 / 1;
    border-radius: 6px;
    background: var(--chip);
  }
  .sk-line {
    display: block;
    height: 12px;
    width: 70%;
    border-radius: 6px;
    background: var(--chip);
  }
</style>
