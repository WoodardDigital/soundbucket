<script lang="ts">
import type {
  AlbumDetail,
  AlbumSummary,
  EpisodeSummary,
  HomeCard,
  ItemSummary,
  RowKind,
  SermonHomeCard,
  ShortcutTile,
} from "@soundbucket/api";
import { ApiError, api } from "$lib/api/client";
import { session } from "$lib/auth/session.svelte";
import { cachedDetail, chapterNumberAt } from "$lib/books-cache";
import { authorsLine, formatAlbumLength, formatLeft, greeting, initialOf } from "$lib/format";
import HomeEditor from "$lib/home/HomeEditor.svelte";
import { cardDomain, cardHref, cardPin, pinKey } from "$lib/home/layout";
import { homeLayout } from "$lib/home/store.svelte";
import { longpress } from "$lib/music/longpress";
import PlaylistTile from "$lib/music/PlaylistTile.svelte";
import SelectButton from "$lib/music/SelectButton.svelte";
import { Selection } from "$lib/music/selection.svelte";
import { downloads } from "$lib/offline/downloads.svelte";
import { episodeDownloads } from "$lib/offline/episode-downloads.svelte";
import { musicDownloads } from "$lib/offline/music-downloads.svelte";
import { player } from "$lib/player/engine.svelte";
import { effectiveProgress, playEpisode, setPlayedMany } from "$lib/podcasts/actions";
import EpisodeRow from "$lib/podcasts/EpisodeRow.svelte";
import EpisodeSelectionBar from "$lib/podcasts/EpisodeSelectionBar.svelte";
import EpisodeSheet from "$lib/podcasts/EpisodeSheet.svelte";
import { episodeProgressPct } from "$lib/podcasts/format";
import { progressStore } from "$lib/progress.svelte";
import { applySermonProgress, isSermonLibrary, sermonPct } from "$lib/sermons";
import { theme } from "$lib/theme.svelte";
import Chip from "$lib/ui/Chip.svelte";
import Cover from "$lib/ui/Cover.svelte";
import DownloadBadge from "$lib/ui/DownloadBadge.svelte";
import Icon from "$lib/ui/Icon.svelte";
import ProgressBar from "$lib/ui/ProgressBar.svelte";
import { toast } from "$lib/ui/toast.svelte";

type Filter = "all" | "books" | "music" | "podcasts";
interface ViewRow {
  id: string;
  kind: RowKind;
  title: string;
  items: unknown[];
}
type Recent = ItemSummary | AlbumSummary;
type Continue = ItemSummary | EpisodeSummary | SermonHomeCard;

// The account's default chip; a chip that is not offered (no such library) falls back to All.
function initialFilter(): Filter {
  const f = session.prefs.homeFilter ?? "all";
  if (f === "books") return session.bookLibraries.length > 0 ? f : "all";
  if (f === "music") return session.musicLibraries.length > 0 ? f : "all";
  if (f === "podcasts") return session.podcastLibraries.length > 0 ? f : "all";
  return "all";
}
let filter = $state<Filter>(initialFilter());
let continueItems = $state<Continue[]>([]);
let newEpisodes = $state<EpisodeSummary[]>([]);
let recent = $state<Recent[]>([]);
let shortcuts = $state<ShortcutTile[]>([]);
// The member's rows from the server (`rows` of GET /api/home); null when it sent none (an older server).
let serverRows = $state<ViewRow[] | null>(null);
let loaded = $state(false);
let error = $state<string | null>(null);
let token = 0;

async function load(): Promise<void> {
  const mine = ++token;
  error = null;
  try {
    const r = await api.home();
    if (mine !== token) return;
    const books = r.recentlyAdded.filter((x): x is ItemSummary => x.kind === "book");
    const rowItems = (r.rows ?? [])
      .flatMap((x) => x.items)
      .filter((c) => c.type === "book" || c.type === "episode") as unknown as (
      | ItemSummary
      | EpisodeSummary
    )[];
    applySermonProgress(
      [...r.continueListening, ...(r.rows ?? []).flatMap((x) => x.items)].filter(
        (x): x is SermonHomeCard =>
          (x as { kind?: string }).kind === "sermon" || (x as { type?: string }).type === "sermon",
      ) as SermonHomeCard[],
    );
    progressStore.applySummaries([
      ...r.continueListening.filter((x): x is ItemSummary | EpisodeSummary => x.kind !== "sermon"),
      ...books,
      ...(r.newEpisodes ?? []),
      ...rowItems.filter((c) => c.progress),
    ]);
    continueItems = r.continueListening;
    newEpisodes = r.newEpisodes ?? [];
    recent = r.recentlyAdded;
    shortcuts = r.shortcuts ?? [];
    serverRows = r.rows ? r.rows.map((x) => ({ ...x, items: x.items })) : null;
    loaded = true;
  } catch (err) {
    if (mine !== token) return;
    if (!(err instanceof ApiError && err.isNetwork)) error = "Couldn't load your library.";
    loaded = true;
  }
}

// Online: fetch (and re-fetch when coming back online). Offline: downloaded books only.
$effect(() => {
  if (!session.offline) void load();
});

const offlineBooks = $derived(
  downloads.completed
    .map((r) => r.detail as ItemSummary)
    .filter((b) => !isSermonLibrary(b.libraryId))
    .sort((a, b) => b.addedAt - a.addedAt),
);
const offlineContinue = $derived(
  offlineBooks.filter((b) => {
    const p = progressStore.get(b.id) ?? b.progress;
    return !!p && p.positionMs > 0 && !p.isFinished;
  }),
);
const offlineAlbums = $derived(
  musicDownloads.completed.filter((r) => r.kind === "album").map((r) => r.snapshot as AlbumDetail),
);
// Offline: downloaded episodes that are started and not finished.
const offlineEpisodes = $derived<EpisodeSummary[]>(
  episodeDownloads.completed
    .map((r) => ({
      ...r.snapshot.episode,
      podcastTitle: r.snapshot.showTitle,
      coverHash: r.snapshot.coverHash,
    }))
    .filter((e) => {
      const p = effectiveProgress(e);
      return !!p && p.positionMs > 0 && !p.isFinished;
    }),
);
// What the Home rows show offline: the same kinds, filled from what is downloaded.
const offlineRecent = $derived<Recent[]>(
  [...offlineBooks, ...offlineAlbums].sort((a, b) => b.addedAt - a.addedAt),
);
const DEFAULT_ROWS: { id: string; kind: RowKind; title: string }[] = [
  { id: "shortcuts", kind: "shortcuts", title: "Jump back in" },
  { id: "continue", kind: "continue", title: "Continue listening" },
  { id: "new_episodes", kind: "new_episodes", title: "New episodes" },
  { id: "recently_added", kind: "recently_added", title: "Recently added" },
];
/** The rows to draw: the server's, or today's four built from the legacy lists. */
const baseRows = $derived<ViewRow[]>(
  serverRows ??
    DEFAULT_ROWS.map((r) => ({
      ...r,
      items:
        r.kind === "shortcuts"
          ? shortcuts
          : r.kind === "continue"
            ? continueItems
            : r.kind === "new_episodes"
              ? newEpisodes
              : recent,
    })),
);

function offlineItems(kind: RowKind): unknown[] {
  if (kind === "continue") return [...offlineContinue, ...offlineEpisodes];
  if (kind === "continue_books") return offlineContinue;
  if (kind === "continue_podcasts") return offlineEpisodes;
  if (kind === "recently_added") return offlineRecent;
  return [];
}

/** One row's items for the active chip (and the offline lists when offline). */
function visibleItems(r: ViewRow): unknown[] {
  const items = session.offline ? offlineItems(r.kind) : r.items;
  // Sermons ride with the Books chip: there is no chip of their own.
  const books = (x: { kind?: string }) => x.kind === "book" || x.kind === "sermon";
  switch (r.kind) {
    case "shortcuts":
      if (session.offline || filter === "books" || filter === "podcasts") return [];
      return (items as ShortcutTile[]).filter(
        (x) => filter === "all" || (x.kind !== "book" && x.kind !== "sermon"),
      );
    case "continue":
    case "continue_books":
    case "continue_podcasts":
      if (filter === "music") return [];
      return (items as Continue[]).filter(
        (x) => filter === "all" || (filter === "books") === books(x),
      );
    case "new_episodes":
      return !session.offline && (filter === "all" || filter === "podcasts") ? items : [];
    case "recently_added":
      if (filter === "podcasts") return [];
      return (items as Recent[]).filter(
        (x) => filter === "all" || (filter === "books") === books(x),
      );
    case "pinned":
      if (session.offline) return [];
      return (items as HomeCard[]).filter((c) => filter === "all" || cardDomain(c) === filter);
  }
}
const displayRows = $derived<ViewRow[]>(baseRows.map((r) => ({ ...r, items: visibleItems(r) })));
const firstShortcuts = $derived(displayRows.find((r) => r.kind === "shortcuts")?.id);
const hasMusicDownloads = $derived(musicDownloads.completed.length > 0);
const showAnyRow = $derived(
  displayRows.some(
    (r) =>
      r.items.length > 0 || (r.kind === "shortcuts" && r.id === firstShortcuts && showFixedTiles),
  ),
);
const showFixedTiles = $derived(filter !== "books" && filter !== "podcasts" && hasMusicDownloads);
const rowsHidden = $derived(serverRows !== null && serverRows.length === 0);
// Titles of pinned things, for the editor's pin lists.
const pinNames = $derived(
  new Map(
    baseRows.flatMap((r) =>
      r.kind === "pinned"
        ? (r.items as HomeCard[]).flatMap((c) => {
            const p = cardPin(c);
            return p ? [[pinKey(p), c.title] as [string, string]] : [];
          })
        : [],
    ),
  ),
);
let editorOpen = $state(false);
async function openEditor(): Promise<void> {
  await homeLayout.load(true);
  editorOpen = true;
}
const tileOf = (x: ShortcutTile & Partial<HomeCard>): ShortcutTile => ({
  kind: x.kind ?? "book",
  id: x.id ?? "liked",
  title: x.title ?? "",
  coverHash: x.coverHash ?? null,
  coverAlbumId: x.coverAlbumId ?? null,
});
const asCont = (x: unknown[]) => x as Continue[];
const asEps = (x: unknown[]) => x as EpisodeSummary[];
const asRecent = (x: unknown[]) => x as Recent[];
const asCards = (x: unknown[]) => x as HomeCard[];
const cardKey = (c: HomeCard) => `${c.type}:${c.id ?? c.view ?? ""}`;
const showChips = $derived(
  session.me !== null && (session.musicLibraries.length > 0 || session.podcastLibraries.length > 0),
);

const noLibraries = $derived(
  !session.offline && session.me !== null && session.me.libraries.length === 0,
);
const scanning = $derived(
  !session.offline &&
    !noLibraries &&
    loaded &&
    !error &&
    recent.length === 0 &&
    continueItems.length === 0 &&
    newEpisodes.length === 0 &&
    session.podcastLibraries.length === 0,
);
const offlineEmpty = $derived(
  session.offline &&
    offlineBooks.length === 0 &&
    offlineAlbums.length === 0 &&
    episodeDownloads.completed.length === 0,
);

function epLine(e: EpisodeSummary): { l1: string; l2: string; pct: number } {
  const p = effectiveProgress(e);
  const left =
    p && p.durationMs > 0 ? Math.max(0, p.durationMs - p.positionMs) : (e.durationMs ?? 0);
  return {
    l1: `${e.podcastTitle} · ${left > 0 ? `${formatAlbumLength(left)} left` : ""}`.replace(
      / · $/,
      "",
    ),
    l2: e.title,
    pct: episodeProgressPct({ progress: p }),
  };
}
let sheetEp = $state<EpisodeSummary | null>(null);

// Multi-select spans the Continue listening episodes and the New episodes rows.
const sel = new Selection(200);
const EP_ROWS: RowKind[] = ["continue", "continue_books", "continue_podcasts", "new_episodes"];
const selectable = $derived<EpisodeSummary[]>([
  ...new Map(
    displayRows
      .filter((r) => EP_ROWS.includes(r.kind))
      .flatMap((r) => r.items as Continue[])
      .filter((x): x is EpisodeSummary => x.kind === "episode")
      .map((e) => [e.id, e] as const),
  ).values(),
]);
const selectableIds = $derived(selectable.map((e) => e.id));
$effect(() => sel.retain(selectableIds));

async function markSelected(played: boolean): Promise<void> {
  const eps = sel.pick(selectable, (e) => e.id);
  sel.exit();
  await setPlayedMany(eps, played);
  if (played) dropFromLists(new Set(eps.map((e) => e.id)));
  toast.show(`Marked ${eps.length} as ${played ? "played" : "unplayed"}`);
}
async function removeSelected(): Promise<void> {
  const eps = sel.pick(selectable, (e) => e.id);
  sel.exit();
  await removeFromHome(eps);
}

function dropFromLists(ids: Set<string>): void {
  continueItems = continueItems.filter((x) => !(x.kind === "episode" && ids.has(x.id)));
  newEpisodes = newEpisodes.filter((x) => !ids.has(x.id));
  if (serverRows) {
    serverRows = serverRows.map((r) =>
      EP_ROWS.includes(r.kind)
        ? {
            ...r,
            items: (r.items as Continue[]).filter((x) => !(x.kind === "episode" && ids.has(x.id))),
          }
        : r,
    );
  }
}

/** Hide episodes from Home (not played): drop them now, ask the server, offer Undo. */
async function removeFromHome(eps: EpisodeSummary[]): Promise<void> {
  if (eps.length === 0) return;
  if (session.offline) {
    toast.show("You're offline");
    return;
  }
  const before = { cont: continueItems, fresh: newEpisodes, rows: serverRows };
  dropFromLists(new Set(eps.map((e) => e.id)));
  try {
    await api.hideHomeEpisodes(eps.map((e) => e.id));
  } catch (err) {
    continueItems = before.cont;
    newEpisodes = before.fresh;
    serverRows = before.rows;
    toast.show(
      err instanceof ApiError && err.isNetwork
        ? "You're offline"
        : "Couldn't remove from Home. Try again.",
    );
    return;
  }
  toast.show(eps.length === 1 ? "Removed from Home" : `Removed ${eps.length} from Home`, {
    action: {
      label: "Undo",
      run: () => {
        continueItems = before.cont;
        newEpisodes = before.fresh;
        serverRows = before.rows;
        Promise.all(eps.map((e) => api.unhideHomeEpisode(e.id))).catch(() => {
          toast.show("Couldn't undo. Try again.");
          void load();
        });
      },
    },
  });
}

function playedChanged(e: EpisodeSummary, played: boolean): void {
  if (played) dropFromLists(new Set([e.id]));
}

async function playEp(e: EpisodeSummary): Promise<void> {
  await playEpisode(e);
  player.openFull();
}

function tileHref(s: ShortcutTile): string {
  if (s.kind === "book") return `/books/${s.id}`;
  if (s.kind === "sermon") return `/sermons/${s.id}`;
  return s.kind === "album" ? `/music/albums/${s.id}` : `/music/playlists/${s.id}`;
}
const recentHref = (x: Recent) => (x.kind === "book" ? `/books/${x.id}` : `/music/albums/${x.id}`);
const kindLine = (x: Recent) =>
  x.kind === "book" ? `Audiobook · ${authorsLine(x.authors)}` : `Album · ${x.albumArtist.name}`;

function lines(b: ItemSummary): { line1: string; line2: string; pct: number } {
  const p = progressStore.get(b.id);
  const pos = p?.positionMs ?? b.progress?.positionMs ?? 0;
  const dur = p?.durationMs || b.progress?.durationMs || b.durationMs;
  const pct = progressStore.percent(b.id, b.progress);
  const ch = chapterNumberAt(cachedDetail(b.id) ?? downloads.recordOf(b.id)?.detail, pos);
  return {
    line1: ch ? `Chapter ${ch}` : `${pct}%`,
    line2: formatLeft(dur - pos),
    pct,
  };
}

function sermonLine(s: SermonHomeCard): { l1: string; l2: string; pct: number } {
  const p = progressStore.get(s.id);
  const pos = p?.positionMs ?? s.progress?.positionMs ?? 0;
  const dur = p?.durationMs || s.progress?.durationMs || s.durationMs || 0;
  return {
    l1: s.preacher?.name ?? "Sermon",
    l2: formatLeft(dur - pos),
    pct: sermonPct(s),
  };
}

async function play(b: ItemSummary | SermonHomeCard): Promise<void> {
  try {
    await player.loadById(b.id, { autoplay: true });
    player.openFull();
  } catch {
    toast.show("Can't play. Check your connection.");
  }
}
</script>

<svelte:head><title>Home · SoundBucket</title></svelte:head>

<div class="home">
  <header>
    <h1 class="page-title">{greeting()}</h1>
    <div class="actions">
      <button
        class="iconbtn"
        aria-label="Customize Home"
        disabled={session.offline}
        onclick={() => void openEditor()}><Icon name="edit" /></button
      >
      {#if theme.theme !== "classic"}
        <a class="iconbtn" href="/search" aria-label="Search"><Icon name="search" /></a>
        <a class="avatar" href="/library/account" aria-label="Account">
          <span>{initialOf(session.displayName)}</span>
        </a>
      {/if}
    </div>
  </header>

  {#if noLibraries}
    {#if (session.me?.hiddenLibraries ?? []).length > 0}
      <p class="empty">All your libraries are hidden. Turn some back on under Account, Libraries shown.</p>
    {:else}
      <p class="empty">Ask an admin to share a library with you.</p>
    {/if}
  {:else if error}
    <div class="alert" role="alert"><Icon name="alert" size={20} />{error}</div>
    <button class="btn-secondary retry" onclick={() => load()}>Try again</button>
  {:else if scanning}
    <p class="empty">Your library is being scanned.</p>
  {:else if offlineEmpty}
    <p class="empty">You're offline and nothing is downloaded yet.</p>
  {:else if !loaded && !session.offline}
    <p class="empty" aria-busy="true">Loading…</p>
  {:else}
    {#if showChips}
      <div class="chips" role="group" aria-label="Show">
        <Chip label="All" pressed={filter === "all"} onclick={() => (filter = "all")} />
        {#if session.bookLibraries.length > 0}
          <Chip label="Books" pressed={filter === "books"} onclick={() => (filter = "books")} />
        {/if}
        {#if session.musicLibraries.length > 0}
          <Chip label="Music" pressed={filter === "music"} onclick={() => (filter = "music")} />
        {/if}
        {#if session.podcastLibraries.length > 0}
          <Chip label="Podcasts" pressed={filter === "podcasts"} onclick={() => (filter = "podcasts")} />
        {/if}
      </div>
    {/if}

    {#each displayRows as r (r.id)}
      {#if r.kind === "shortcuts"}
      {#if (r.items.length > 0 || (showFixedTiles && r.id === firstShortcuts))}
        <ul class="tiles" aria-label="Shortcuts">
          {#each (r.items as (ShortcutTile & Partial<HomeCard>)[]).map(tileOf) as s (`${s.kind}:${s.id}`)}
            <li>
              <a class="tile" href={tileHref(s)}>
                <span class="tart">
                  {#if s.kind === "liked"}
                    <PlaylistTile name={s.title} liked />
                  {:else if s.kind === "playlist"}
                    <PlaylistTile name={s.title} coverAlbumId={s.coverAlbumId} coverHash={s.coverHash} />
                  {:else}
                    <Cover id={s.id} title={s.title} coverHash={s.coverHash} radius={0} fontSize={9} />
                  {/if}
                </span>
                <span class="tname">{s.title}</span>
              </a>
            </li>
          {/each}
          {#if showFixedTiles && r.id === firstShortcuts}
            <li>
              <a class="tile fixed" href="/library/downloads">
                <span class="tart mark dl">↓</span><span class="tname">Downloaded</span>
              </a>
            </li>
          {/if}
          {#if r.id === firstShortcuts}
          <li>
            <a class="tile fixed" href="/music?tab=albums">
              <span class="tart mark new">New</span><span class="tname">Recently added</span>
            </a>
          </li>
          {/if}
        </ul>
      {/if}

      {:else if r.kind === "continue" || r.kind === "continue_books" || r.kind === "continue_podcasts"}
      {#if r.items.length > 0}
        <section aria-labelledby={`h-${r.id}`}>
          <div class="sechead">
            <h2 id={`h-${r.id}`} class="section-title">{r.title}</h2>
            {#if (r.items as Continue[]).some((x) => x.kind === "episode")}<SelectButton {sel} />{/if}
          </div>
          <ul class="row scroll">
            {#each asCont(r.items) as b (b.id)}
              {#if b.kind === "episode"}
                {@const l = epLine(b)}
                <li class="citem">
                  <a
                    href={`/podcasts/${b.podcastId}`}
                    class="clink"
                    aria-label={`${b.title}, ${l.l1}`}
                    onclick={(ev) => {
                      if (!sel.active) return;
                      ev.preventDefault();
                      sel.click(selectableIds, b.id, ev.shiftKey);
                    }}
                    use:longpress={() => !sel.active && sel.enter(b.id)}
                  >
                    <span class="art">
                      <Cover id={b.podcastId} title={b.podcastTitle} coverHash={b.coverHash} />
                      <span class="bar"><ProgressBar pct={l.pct} /></span>
                    </span>
                    <span class="l1">{b.title}</span>
                    <span class="l2">
                      {#if episodeDownloads.isDownloaded(b.id)}<DownloadBadge />{/if}{l.l1}
                    </span>
                  </a>
                  {#if sel.active}
                    <input
                      type="checkbox"
                      class="cchk"
                      checked={sel.has(b.id)}
                      aria-label={`Select ${b.title}`}
                      onclick={(ev) => {
                        sel.click(selectableIds, b.id, ev.shiftKey);
                        ev.currentTarget.checked = sel.has(b.id);
                      }}
                    />
                  {:else}
                  <button class="play" aria-label={`Play ${b.title}`} onclick={() => playEp(b)}>
                    <Icon name="play" size={20} />
                  </button>
                  <button class="emore" aria-label={`More options for ${b.title}`} onclick={() => (sheetEp = b)}>
                    <Icon name="more" size={18} />
                  </button>
                  {/if}
                </li>
              {:else if b.kind === "sermon"}
                {@const l = sermonLine(b)}
                <li class="citem">
                  <a href={`/sermons/${b.id}`} class="clink" aria-label={`${b.title}, ${l.l1}, ${l.l2}`}>
                    <span class="art">
                      <Cover id={b.id} title={b.title} coverHash={b.coverHash ?? null} />
                      <span class="bar"><ProgressBar pct={l.pct} /></span>
                    </span>
                    <span class="l1">{b.title}</span>
                    <span class="l2">
                      {#if downloads.isDownloaded(b.id)}<DownloadBadge />{/if}{l.l1} · {l.l2}
                    </span>
                  </a>
                  <button class="play" aria-label={`Play ${b.title}`} onclick={() => play(b)}>
                    <Icon name="play" size={20} />
                  </button>
                </li>
              {:else}
                {@const l = lines(b)}
                <li class="citem">
                  <a href={`/books/${b.id}`} class="clink" aria-label={`${b.title}, ${l.line1}, ${l.line2}`}>
                    <span class="art">
                      <Cover id={b.id} title={b.title} coverHash={b.coverHash} />
                      <span class="bar"><ProgressBar pct={l.pct} /></span>
                    </span>
                    <span class="l1">{b.title}</span>
                    <span class="l2">
                      {#if downloads.isDownloaded(b.id)}<DownloadBadge />{/if}{l.line1} · {l.line2}
                    </span>
                  </a>
                  <button class="play" aria-label={`Play ${b.title}`} onclick={() => play(b)}>
                    <Icon name="play" size={20} />
                  </button>
                </li>
              {/if}
            {/each}
          </ul>
        </section>
      {/if}

      {:else if r.kind === "new_episodes"}
      {#if r.items.length > 0}
        <section aria-labelledby={`h-${r.id}`}>
          <div class="sechead">
            <h2 id={`h-${r.id}`} class="section-title">{r.title}</h2>
            <span class="secbtns">
              <SelectButton {sel} />
              <button class="clear" disabled={session.offline} onclick={() => void removeFromHome(r.items as EpisodeSummary[])}>Clear</button>
            </span>
          </div>
          <div class="newlist">
            {#each asEps(r.items) as e (e.id)}<EpisodeRow ep={e} onmore={(x) => (sheetEp = x)} {sel} order={selectableIds} />{/each}
          </div>
        </section>
      {/if}

      {:else if r.kind === "recently_added"}
      {#if r.items.length > 0}
        <section aria-labelledby={`h-${r.id}`}>
          <h2 id={`h-${r.id}`} class="section-title">{r.title}</h2>
          <div class="grid">
            {#each asRecent(r.items) as x (`${x.kind}:${x.id}`)}
              <a class="rcard" href={recentHref(x)}>
                <span class="rart"><Cover id={x.id} title={x.title} coverHash={x.coverHash} /></span>
                <span class="rtitle">{x.title}</span>
                <span class="rsub">
                  {#if x.kind === "book" ? downloads.isDownloaded(x.id) : musicDownloads.isDownloaded("album", x.id)}<DownloadBadge />{/if}{kindLine(x)}
                </span>
              </a>
            {/each}
          </div>
        </section>
      {/if}
      {:else if r.kind === "pinned"}
      {#if r.items.length > 0}
        <section aria-labelledby={`h-${r.id}`}>
          <h2 id={`h-${r.id}`} class="section-title">{r.title}</h2>
          <ul class="pins scroll">
            {#each asCards(r.items) as c (cardKey(c))}
              <li class="pin">
                <a
                  href={cardHref(c)}
                  class="clink"
                  aria-label={c.subtitle ? `${c.title}, ${c.subtitle}` : c.title}
                >
                  <span class="art">
                    {#if c.type === "liked"}
                      <PlaylistTile name={c.title} liked />
                    {:else if c.type === "playlist"}
                      <PlaylistTile
                        name={c.title}
                        coverAlbumId={(c as { coverAlbumId?: string | null }).coverAlbumId}
                        coverHash={c.coverHash ?? null}
                      />
                    {:else}
                      <Cover
                        id={c.coverId ?? c.id ?? c.title}
                        title={c.title}
                        coverHash={c.coverHash ?? null}
                      />
                    {/if}
                  </span>
                  <span class="l1">{c.title}</span>
                  {#if c.subtitle}<span class="l2">{c.subtitle}</span>{/if}
                </a>
              </li>
            {/each}
          </ul>
        </section>
      {/if}
      {/if}
    {/each}

    {#if rowsHidden || (loaded && !session.offline && !showAnyRow && serverRows !== null && serverRows.length > 0 && filter === "all")}
      <p class="empty">Nothing to show yet. Use Customize to add rows to Home.</p>
    {/if}

    <EpisodeSelectionBar
      {sel}
      ids={selectableIds}
      onplayed={(p) => void markSelected(p)}
      onremovehome={() => void removeSelected()}
    />

    <EpisodeSheet
      ep={sheetEp}
      onclose={() => (sheetEp = null)}
      onremovehome={(x) => void removeFromHome([x])}
      onplayedchange={playedChanged}
    />

  {/if}
</div>

<HomeEditor
  open={editorOpen}
  onclose={() => (editorOpen = false)}
  onsaved={() => void load()}
  names={pinNames}
/>

<style>
  .home {
    padding: 20px 16px 24px;
  }
  header {
    display: flex;
    align-items: center;
    justify-content: space-between;
  }
  .actions {
    display: flex;
    align-items: center;
    gap: 4px;
  }
  .iconbtn {
    width: 48px;
    height: 48px;
    display: flex;
    align-items: center;
    justify-content: center;
    border-radius: 50%;
  }
  .avatar {
    width: 48px;
    height: 48px;
    display: flex;
    align-items: center;
    justify-content: center;
    border-radius: 50%;
  }
  .avatar span {
    width: 32px;
    height: 32px;
    border-radius: 50%;
    background: var(--accent);
    color: var(--on-accent);
    display: flex;
    align-items: center;
    justify-content: center;
    font-weight: 700;
    font-size: 14px;
  }
  section {
    margin-top: 28px;
  }
  .section-title {
    margin-bottom: 12px;
  }
  .sechead {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
  }
  .secbtns {
    display: flex;
    align-items: center;
    gap: 4px;
    margin-top: -12px;
  }
  .cchk {
    position: absolute;
    top: 8px;
    left: 8px;
    width: 28px;
    height: 28px;
    accent-color: var(--accent);
  }
  .clear {
    min-height: 44px;
    padding: 0 8px;
    font-size: 13px;
    font-weight: 600;
    color: var(--accent-text);
  }
  .clear:disabled {
    opacity: 0.5;
  }
  .emore {
    position: absolute;
    top: 4px;
    right: 4px;
    width: 32px;
    height: 32px;
    border-radius: 50%;
    background: rgba(0, 0, 0, 0.55);
    color: #fff;
    display: flex;
    align-items: center;
    justify-content: center;
  }
  .row {
    list-style: none;
    margin: 0 -16px;
    padding: 0 16px;
    display: flex;
    gap: 14px;
    overflow-x: auto;
  }
  .citem {
    position: relative;
    width: 148px;
    flex: none;
  }
  .clink {
    display: flex;
    flex-direction: column;
    gap: 4px;
    border-radius: 8px;
  }
  .art {
    position: relative;
    display: block;
    margin-bottom: 4px;
  }
  .bar {
    position: absolute;
    left: 0;
    right: 0;
    bottom: 0;
  }
  .l1 {
    font-size: 13px;
    font-weight: 600;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .l2 {
    font-size: 12px;
    color: var(--muted);
    display: flex;
    align-items: center;
    gap: 4px;
    white-space: nowrap;
    overflow: hidden;
  }
  .play {
    position: absolute;
    top: 92px;
    right: 8px;
    width: 48px;
    height: 48px;
    border-radius: 50%;
    background: var(--accent);
    color: var(--on-accent);
    display: flex;
    align-items: center;
    justify-content: center;
    box-shadow: 0 4px 12px rgba(0, 0, 0, 0.45);
  }
  .pins {
    list-style: none;
    margin: 0 -16px;
    padding: 0 16px;
    display: flex;
    gap: 14px;
    overflow-x: auto;
  }
  .pin {
    width: 148px;
    flex: none;
  }
  .grid {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 20px 14px;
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
    /* "Pick up where you left off": wide horizontal cards instead of a scrolling strip. */
    .row {
      margin: 0;
      padding: 0;
      overflow: visible;
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(340px, 1fr));
      gap: 16px;
    }
    .citem {
      width: auto;
      min-width: 0;
      border-radius: var(--radius-card);
      background: var(--surface-2);
    }
    .clink {
      display: grid;
      grid-template-columns: 96px minmax(0, 1fr);
      grid-template-rows: 1fr 1fr;
      column-gap: 14px;
      row-gap: 2px;
      align-items: center;
      padding: 10px 72px 10px 10px;
      min-height: 64px;
    }
    .clink .art {
      grid-row: 1 / span 2;
      margin: 0;
    }
    .clink .l1 {
      align-self: end;
      font-size: 14px;
    }
    .clink .l2 {
      align-self: start;
    }
    .play {
      top: 50%;
      right: 12px;
      transform: translateY(-50%);
    }
  }
  @media (min-width: 1100px) {
    .newlist {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      column-gap: 24px;
    }
  }
  .chips {
    display: flex;
    gap: 8px;
    margin-top: 16px;
  }
  .tiles {
    list-style: none;
    margin: 16px 0 0;
    padding: 0;
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 8px;
  }
  @media (min-width: 700px) {
    .tiles {
      grid-template-columns: repeat(3, minmax(0, 1fr));
    }
  }
  @media (min-width: 1100px) {
    .tiles {
      grid-template-columns: repeat(4, minmax(0, 1fr));
    }
  }
  .tile {
    display: flex;
    align-items: center;
    gap: 10px;
    height: 56px;
    border-radius: 6px;
    background: var(--surface-2);
    overflow: hidden;
    min-width: 0;
  }
  .tart {
    width: 56px;
    height: 56px;
    flex: none;
    display: flex;
    align-items: center;
    justify-content: center;
  }
  .tart.mark {
    font-weight: 700;
    font-size: 14px;
  }
  .tart.dl {
    background: var(--tag-ok-bg);
    color: var(--tag-ok-text);
  }
  .tart.new {
    background: var(--tag-new-bg);
    color: var(--tag-new-text);
  }
  .tname {
    font-size: 13px;
    font-weight: 600;
    padding-right: 8px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .rcard {
    display: flex;
    flex-direction: column;
    gap: 4px;
    min-width: 0;
    border-radius: 8px;
  }
  .rtitle {
    font-size: 14px;
    font-weight: 600;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .rsub {
    font-size: 12px;
    color: var(--muted);
    display: flex;
    align-items: center;
    gap: 4px;
    overflow: hidden;
    white-space: nowrap;
  }
  .empty {
    margin: 48px 0;
    text-align: center;
    color: var(--muted);
    font-size: 14px;
  }
  .retry {
    margin-top: 12px;
  }
</style>
