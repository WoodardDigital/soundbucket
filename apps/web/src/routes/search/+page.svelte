<script lang="ts">
import type {
  ItemSummary,
  MusicSearchResponse,
  PodcastSearchResponse,
  SermonSummary,
} from "@soundbucket/api";
import { untrack } from "svelte";
import { goto } from "$app/navigation";
import { page } from "$app/state";
import { ApiError, api } from "$lib/api/client";
import { session } from "$lib/auth/session.svelte";
import { artistsLine, formatTrackTime, songCount } from "$lib/format";
import AddToPlaylistSheet from "$lib/music/AddToPlaylistSheet.svelte";
import AlbumCard from "$lib/music/AlbumCard.svelte";
import { longpress } from "$lib/music/longpress";
import { playAlbumFrom, playTracks } from "$lib/music/play";
import SelectButton from "$lib/music/SelectButton.svelte";
import SelectionBar from "$lib/music/SelectionBar.svelte";
import SelectMark from "$lib/music/SelectMark.svelte";
import { Selection } from "$lib/music/selection.svelte";
import { playEpisode } from "$lib/podcasts/actions";
import { relativeDay } from "$lib/podcasts/format";
import { progressStore } from "$lib/progress.svelte";
import { requestsStore } from "$lib/requests/store.svelte";
import { bookSearches, musicSearches, podcastSearches, sermonSearches } from "$lib/search-cache";
import { applySermonProgress } from "$lib/sermons";
import BookRow from "$lib/ui/BookRow.svelte";
import Icon from "$lib/ui/Icon.svelte";
import SermonRow from "$lib/ui/SermonRow.svelte";

// The query starts from ?q= (the Classic top bar's search field links here) and follows it.
const urlQuery = $derived(page.url.searchParams.get("q") ?? "");
let qInput = $state(untrack(() => urlQuery));
let q = $state(untrack(() => urlQuery.trim()));
// Coming back to a search that is already typed in should not pop the keyboard up.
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

// The settled query is written to the URL (replacing the entry, so no history step per search):
// going to an album and back, or a reload, returns to the same search. A real navigation, not
// shallow `replaceState`: that keeps the old page URL in history, so Back reopened an empty search.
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
let results = $state<ItemSummary[]>([]);
let total = $state(0);
let loading = $state(false);
let error = $state<string | null>(null);
let ctl: AbortController | null = null;

$effect(() => {
  const v = qInput.trim();
  const t = setTimeout(() => {
    q = v;
  }, 250);
  return () => clearTimeout(t);
});

$effect(() => {
  const term = q;
  ctl?.abort();
  if (!term) {
    results = [];
    total = 0;
    loading = false;
    error = null;
    return;
  }
  const mine = new AbortController();
  ctl = mine;
  // Last results for this term show at once; the fetch below refreshes them quietly.
  const cached = untrack(() => bookSearches.get(scope, term));
  if (cached) {
    results = cached.items;
    total = cached.total;
  }
  loading = true;
  error = null;
  api
    .items({ q: term, limit: 50, offset: 0, layout: "books" }, mine.signal)
    .then((r) => {
      if (mine.signal.aborted) return;
      progressStore.applySummaries(r.items);
      results = r.items;
      total = r.total;
      bookSearches.set(scope, term, { items: r.items, total: r.total });
    })
    .catch((err) => {
      if (mine.signal.aborted || (err instanceof DOMException && err.name === "AbortError")) return;
      if (cached) return; // keep what is on screen rather than flash an error over it
      results = [];
      error =
        err instanceof ApiError && err.isNetwork
          ? "Can't reach the server."
          : err instanceof ApiError && err.status === 400
            ? null
            : "Couldn't search.";
    })
    .finally(() => {
      if (ctl === mine) loading = false;
    });
  return () => mine.abort();
});

// Music results come from their own endpoint and never block or fail the book results.
const hasMusic = $derived(session.musicLibraries.length > 0);
// The "Request an album" row appears only when Lidarr is set up and this person may ask.
$effect(() => {
  if (hasMusic && !session.offline) untrack(() => void requestsStore.load());
});
let music = $state<MusicSearchResponse | null>(null);

$effect(() => {
  const term = q;
  music = untrack(() => musicSearches.get(scope, term)) ?? null;
  if (!term || !hasMusic || session.offline) return;
  const mine = new AbortController();
  api
    .musicSearch(term, 6, mine.signal)
    .then((r) => {
      if (mine.signal.aborted) return;
      music = r;
      musicSearches.set(scope, term, r);
    })
    .catch(() => {
      // book results still show
    });
  return () => mine.abort();
});

const musicCount = $derived(
  music
    ? music.albums.length + music.artists.length + music.tracks.length + music.playlists.length
    : 0,
);

// Podcast results (shows and episodes) likewise come from their own endpoint.
const hasPodcasts = $derived(session.podcastLibraries.length > 0);
let pods = $state<PodcastSearchResponse | null>(null);

$effect(() => {
  const term = q;
  pods = untrack(() => podcastSearches.get(scope, term)) ?? null;
  if (!term || !hasPodcasts || session.offline) return;
  const mine = new AbortController();
  api
    .podcastSearch(term, 6, mine.signal)
    .then((r) => {
      if (mine.signal.aborted) return;
      pods = r;
      podcastSearches.set(scope, term, r);
    })
    .catch(() => {
      // book results still show
    });
  return () => mine.abort();
});

// Sermons are their own group (title, preacher and series match); they never join the books.
const hasSermons = $derived(session.hasSermons);
let sermons = $state<SermonSummary[]>([]);

$effect(() => {
  const term = q;
  sermons = untrack(() => sermonSearches.get(scope, term)) ?? [];
  if (!term || !hasSermons || session.offline) return;
  const mine = new AbortController();
  api
    .sermons({ q: term, limit: 20 }, mine.signal)
    .then((r) => {
      if (mine.signal.aborted) return;
      applySermonProgress(r.items);
      sermons = r.items;
      sermonSearches.set(scope, term, r.items);
    })
    .catch(() => {
      // the other groups still show
    });
  return () => mine.abort();
});

const podCount = $derived(pods ? pods.podcasts.length + pods.episodes.length : 0);

// Multi-select for the music albums and songs. Only one of the two is active at a time, and a
// new search drops the selection (the rows it pointed at are gone). Nothing here touches the query.
const albumSel = new Selection(100);
const songSel = new Selection(500);
const albumIds = $derived(music?.albums.map((a) => a.id) ?? []);
const songIds = $derived(music?.tracks.map((t) => t.id) ?? []);
const pickedAlbums = $derived(albumSel.pick(music?.albums ?? [], (a) => a.id));
const pickedSongs = $derived(songSel.pick(music?.tracks ?? [], (t) => t.id));
let bulkAlbums = $state(false);
let bulkSongs = $state(false);

$effect(() => {
  if (albumSel.active) untrack(() => songSel.exit());
});
$effect(() => {
  if (songSel.active) untrack(() => albumSel.exit());
});
$effect(() => {
  void music;
  untrack(() => {
    albumSel.exit();
    songSel.exit();
  });
});

function tapSong(t: { id: string; albumId: string }, e: MouseEvent) {
  if (!songSel.active) void playAlbumFrom(t.albumId, t.id);
  else songSel.click(songIds, t.id, e.shiftKey);
}

function back(): void {
  if (history.length > 1) history.back();
  else void goto("/");
}
</script>

<svelte:head><title>Search · SoundBucket</title></svelte:head>

<div class="wrap">
  <div class="bar">
    <button class="backbtn" aria-label="Back" onclick={back}><Icon name="back" /></button>
    <div class="field">
      <Icon name="search" size={18} />
      <label class="sr-only" for="search-input">
        {hasMusic ? "Search books and music" : "Search books"}
      </label>
      <!-- svelte-ignore a11y_autofocus -->
      <input
        id="search-input"
        type="search"
        placeholder="Search title or author"
        autocomplete="off"
        autofocus={startEmpty}
        bind:value={qInput}
      />
    </div>
  </div>

  {#if error}
    <div class="alert" role="alert"><Icon name="alert" size={20} />{error}</div>
  {:else if !q}
    <p class="hint">Search your books by title, author or series.</p>
  {:else if loading && results.length === 0}
    <p class="hint" aria-busy="true">Searching…</p>
  {:else if results.length === 0 && musicCount === 0 && podCount === 0 && sermons.length === 0}
    <p class="hint">No books match "{q}".</p>
  {:else}
    {#if results.length > 0}
      {#if musicCount > 0 || podCount > 0 || sermons.length > 0}<h2 class="section-title sec">Books</h2>{/if}
      <p class="count" aria-live="polite">{total} {total === 1 ? "result" : "results"}</p>
      <ul class="list">
        {#each results as b (b.id)}
          <li><BookRow item={b} /></li>
        {/each}
      </ul>
    {/if}
    {#if sermons.length > 0}
      <section aria-label="Sermon results">
        <h2 class="section-title sec">Sermons</h2>
        <ul class="list">
          {#each sermons as s (s.id)}
            <li><SermonRow item={s} /></li>
          {/each}
        </ul>
      </section>
    {/if}
    {#if pods && podCount > 0}
      <section aria-label="Podcast results">
        <h2 class="section-title sec">Podcasts</h2>
        {#if pods.podcasts.length > 0}
          <h3 class="sub">Shows</h3>
          <ul class="list">
            {#each pods.podcasts as p (p.id)}
              <li>
                <a class="mrow" href={`/podcasts/${p.id}`}>
                  <span class="t">{p.title}</span>
                  <span class="s">Podcast{p.author ? ` · ${p.author}` : ""}</span>
                </a>
              </li>
            {/each}
          </ul>
        {/if}
        {#if pods.episodes.length > 0}
          <h3 class="sub">Episodes</h3>
          <ul class="list">
            {#each pods.episodes as e (e.id)}
              <li>
                <button class="mrow" onclick={() => void playEpisode(e)}>
                  <span class="t">{e.title}</span>
                  <span class="s">{e.podcastTitle} · {relativeDay(e.pubDate)}</span>
                </button>
              </li>
            {/each}
          </ul>
        {/if}
      </section>
    {/if}
    {#if music && musicCount > 0}
      <section aria-label="Music results">
        <h2 class="section-title sec">Music</h2>
        {#if music.albums.length > 0}
          <div class="subrow">
            <h3 class="sub">Albums</h3>
            <SelectButton sel={albumSel} />
          </div>
          <div class="grid">
            {#each music.albums as a (a.id)}<AlbumCard album={a} sel={albumSel} order={albumIds} />{/each}
          </div>
        {/if}
        {#if music.artists.length > 0}
          <h3 class="sub">Artists</h3>
          <ul class="list">
            {#each music.artists as a (a.id)}
              <li>
                <a class="mrow" href={`/music/artists/${a.id}`}>
                  <span class="t">{a.name}</span>
                  <span class="s">Artist · {songCount(a.trackCount)}</span>
                </a>
              </li>
            {/each}
          </ul>
        {/if}
        {#if music.tracks.length > 0}
          <div class="subrow">
            <h3 class="sub">Songs</h3>
            <SelectButton sel={songSel} />
          </div>
          <ul class="list">
            {#each music.tracks as t (t.id)}
              {@const on = songSel.has(t.id)}
              <li
                class:picked={songSel.active && on}
                use:longpress={() => !songSel.active && songSel.enter(t.id)}
              >
                <button
                  class="mrow song"
                  aria-pressed={songSel.active ? on : undefined}
                  onclick={(e) => tapSong(t, e)}
                >
                  {#if songSel.active}<SelectMark {on} />{/if}
                  <span class="stxt">
                    <span class="t">{t.title}</span>
                    <span class="s">
                      {artistsLine(t.artists)} · {t.albumTitle} · {formatTrackTime(t.durationMs)}
                    </span>
                  </span>
                </button>
              </li>
            {/each}
          </ul>
        {/if}
        {#if music.playlists.length > 0}
          <h3 class="sub">Playlists</h3>
          <ul class="list">
            {#each music.playlists as p (p.id)}
              <li>
                <a class="mrow" href={`/music/playlists/${p.id}`}>
                  <span class="t">{p.name}</span>
                  <span class="s">Playlist · {songCount(p.trackCount)}</span>
                </a>
              </li>
            {/each}
          </ul>
        {/if}
      </section>
    {/if}
  {/if}

  {#if q.length >= 2 && requestsStore.canRequest && !session.offline}
    <a class="reqrow" href={`/music/requests/new?q=${encodeURIComponent(q)}`}>
      <span class="reqtxt">
        <span class="reqq">Can't find it?</span>
        <span class="reqa">Request an album</span>
      </span>
      <Icon name="chevron" size={18} />
    </a>
  {/if}
</div>

<SelectionBar
  sel={albumSel}
  noun="album"
  ids={albumIds}
  disabled={session.offline}
  onadd={() => (bulkAlbums = true)}
/>
<SelectionBar
  sel={songSel}
  noun="song"
  ids={songIds}
  disabled={session.offline}
  onadd={() => (bulkSongs = true)}
  onplay={() => void playTracks(pickedSongs)}
/>
<AddToPlaylistSheet
  bind:open={bulkAlbums}
  target={{
    kind: "albums",
    albumIds: pickedAlbums.map((a) => a.id),
    label: pickedAlbums.length === 1 ? "1 album" : `${pickedAlbums.length} albums`,
  }}
  onadded={() => albumSel.exit()}
/>
<AddToPlaylistSheet
  bind:open={bulkSongs}
  target={{
    kind: "tracks",
    trackIds: pickedSongs.map((t) => t.id),
    label: songCount(pickedSongs.length),
  }}
  onadded={() => songSel.exit()}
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
  .alert {
    margin: 16px;
  }
  .hint,
  .count {
    margin: 32px 16px;
    text-align: center;
    color: var(--muted);
    font-size: 14px;
  }
  .count {
    margin: 12px 16px 4px;
    text-align: left;
    font-size: 12px;
  }
  .list {
    list-style: none;
    margin: 0;
    padding: 0;
  }
  .sec {
    margin: 20px 16px 0;
  }
  .sub {
    margin: 14px 16px 6px;
    font-size: 12px;
    font-weight: 600;
    color: var(--muted);
  }
  .grid {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 16px 14px;
    padding: 0 16px;
  }
  @media (min-width: 700px) {
    .grid {
      grid-template-columns: repeat(auto-fill, minmax(176px, 1fr));
      gap: 24px 18px;
    }
  }
  @media (min-width: 1100px) {
    .list {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      column-gap: 8px;
    }
  }
  .mrow {
    width: 100%;
    min-height: 56px;
    padding: 6px 16px;
    display: flex;
    flex-direction: column;
    justify-content: center;
    gap: 2px;
    text-align: left;
  }
  .subrow {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding-right: 16px;
  }
  .mrow.song {
    flex-direction: row;
    align-items: center;
    gap: 12px;
  }
  .stxt {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .picked {
    background: var(--surface);
  }
  .reqrow {
    display: flex;
    align-items: center;
    gap: 12px;
    min-height: 56px;
    margin: 20px 16px 0;
    padding: 6px 14px;
    border-radius: 8px;
    background: var(--surface-2);
    color: var(--muted);
  }
  .reqtxt {
    flex: 1;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .reqq {
    font-size: 12px;
    color: var(--muted);
  }
  .reqa {
    font-size: 14px;
    font-weight: 700;
    color: var(--text);
  }
  .mrow .t {
    font-size: 14px;
    font-weight: 600;
  }
  .mrow .s {
    font-size: 12px;
    color: var(--muted);
  }
</style>
