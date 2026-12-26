<script lang="ts">
import type { AlbumDetail, TrackSummary } from "@soundbucket/api";
import { goto } from "$app/navigation";
import { page } from "$app/state";
import { ApiError, api } from "$lib/api/client";
import { session } from "$lib/auth/session.svelte";
import {
  albumTypeWord,
  coverColors,
  formatAlbumLength,
  formatTrackTime,
  songCount,
  trackCount as trackCountText,
} from "$lib/format";
import PinToHome from "$lib/home/PinToHome.svelte";
import AddToPlaylistSheet from "$lib/music/AddToPlaylistSheet.svelte";
import DownloadButton from "$lib/music/detail/DownloadButton.svelte";
import DownloadNote from "$lib/music/detail/DownloadNote.svelte";
import { likeAllMenuItem, likeMenuItem } from "$lib/music/like-menu";
import { longpress } from "$lib/music/longpress";
import { playTracks } from "$lib/music/play";
import RowMenu from "$lib/music/RowMenu.svelte";
import { radioMenuItem, trackSeed } from "$lib/music/radio-menu";
import SelectButton from "$lib/music/SelectButton.svelte";
import SelectionBar from "$lib/music/SelectionBar.svelte";
import SelectMark from "$lib/music/SelectMark.svelte";
import { Selection } from "$lib/music/selection.svelte";
import { musicDownloads } from "$lib/offline/music-downloads.svelte";
import { player } from "$lib/player/engine.svelte";
import { musicPlayer } from "$lib/player/music-engine.svelte";
import { shareMenuItems } from "$lib/shares/menu";
import { trackShareTarget } from "$lib/shares/targets";
import Cover from "$lib/ui/Cover.svelte";
import Icon from "$lib/ui/Icon.svelte";
import { toast } from "$lib/ui/toast.svelte";

const id = $derived(page.params.id ?? "");

// Raw: payloads are replaced, never mutated, so no deep proxies over every track.
let detail = $state.raw<AlbumDetail | null>(null);
let live = $state.raw<AlbumDetail | null>(null); // fresh from the server (null offline)
let loading = $state(true);
let failure = $state<"offline" | "notfound" | "error" | null>(null);
let menu = $state(false);
let addOpen = $state(false);
let trackMenu = $state(false);
let menuTrack = $state<TrackSummary | null>(null);
let addTrackOpen = $state(false);
let token = 0;

async function load(albumId: string): Promise<void> {
  const mine = ++token;
  loading = true;
  failure = null;
  const snapshot = () =>
    (musicDownloads.recordOf("album", albumId)?.snapshot as AlbumDetail) ?? null;
  let d: AlbumDetail | null = null;
  let fresh: AlbumDetail | null = null;
  if (session.offline) {
    d = snapshot();
    if (!d) failure = "offline";
  } else {
    try {
      fresh = d = await api.album(albumId);
    } catch (err) {
      if (err instanceof ApiError && err.isNetwork) {
        d = snapshot();
        failure = d ? null : "offline";
      } else if (err instanceof ApiError && err.status === 404) {
        d = snapshot();
        if (d) void musicDownloads.markGone("album", albumId);
        else failure = "notfound";
      } else {
        failure = "error";
      }
    }
  }
  if (mine !== token) return;
  detail = d;
  live = fresh;
  loading = false;
}

$effect(() => {
  const albumId = id;
  if (albumId) void load(albumId);
});

const offline = $derived(session.offline);
const here = $derived(!!detail && musicPlayer.isCurrentContext("album", detail.id));
const currentId = $derived(here ? (musicPlayer.current?.id ?? null) : null);
const shuffleOn = $derived(musicPlayer.shuffle);
const status = $derived(detail ? musicDownloads.statusOf("album", detail.id) : "none");
const showDownload = $derived(!!detail && (detail.canDownload || status !== "none"));
const headBg = $derived(coverColors(detail?.title ?? "").bg);
const meta = $derived.by(() => {
  if (!detail) return "";
  const parts: string[] = [albumTypeWord(detail.type)];
  if (detail.year) parts.push(String(detail.year));
  parts.push(trackCountText(detail.trackCount));
  if (detail.discCount > 1) parts.push(`${detail.discCount} discs`);
  if (detail.discCount > 1 || detail.durationMs >= 3_600_000)
    parts.push(formatAlbumLength(detail.durationMs));
  return parts.join(" · ");
});

type Row = { track: TrackSummary; disc: number | null; label: string };
const rows = $derived.by<Row[]>(() => {
  if (!detail) return [];
  const multi = detail.discCount > 1 || new Set(detail.tracks.map((t) => t.disc)).size > 1;
  let last = -1;
  return detail.tracks.map((t, i) => {
    const header = multi && t.disc !== last ? t.disc : null;
    last = t.disc;
    return { track: t, disc: header, label: String(t.number ?? i + 1) };
  });
});

// Multi-select (an album is far under the 500-song request limit).
const sel = new Selection();
const order = $derived(rows.map((r) => r.track.id));
const picked = $derived(sel.pick(detail?.tracks ?? [], (t) => t.id));
let bulkOpen = $state(false);

function tap(t: TrackSummary, e: MouseEvent): void {
  if (sel.active) sel.click(order, t.id, e.shiftKey);
  else void playFrom(t);
}

function openTrackMenu(t: TrackSummary): void {
  menuTrack = t;
  trackMenu = true;
}

const trackItems = $derived.by(() => {
  const t = menuTrack;
  if (!t) return [];
  return [
    {
      label: "Add to playlist",
      icon: "playlist-add",
      disabled: offline,
      onselect: () => (addTrackOpen = true),
    },
    likeMenuItem(t.id),
    radioMenuItem(trackSeed(t.id)),
    ...shareMenuItems(trackShareTarget(t)),
  ];
});

function available(t: TrackSummary): boolean {
  return !offline || musicDownloads.isTrackDownloaded(t.id);
}

function ctx() {
  const d = detail as AlbumDetail;
  return { type: "album" as const, id: d.id, name: d.title, tracks: d.tracks };
}

async function playFrom(t: TrackSummary): Promise<void> {
  if (!detail || !available(t)) return;
  await musicPlayer.playContext(ctx(), t.id, { shuffle: musicPlayer.shuffle });
}

async function playMain(): Promise<void> {
  if (!detail) return;
  try {
    if (here && musicPlayer.current && !musicPlayer.stopped) {
      if (!musicPlayer.playing) await musicPlayer.play();
    } else {
      await musicPlayer.playContext(ctx(), null, { shuffle: musicPlayer.shuffle });
    }
    player.openFull();
  } catch {
    toast.show("Can't play. Check your connection.");
  }
}

function back(): void {
  if (history.length > 1) history.back();
  else void goto("/music?tab=albums");
}

function toArtist(): void {
  if (detail) void goto(`/music/artists/${detail.albumArtist.id}`);
}

const idle = "Streams from the server · tap the download icon to keep it offline";
</script>

<svelte:head><title>{detail ? `${detail.title} · SoundBucket` : "Album · SoundBucket"}</title></svelte:head>

{#if loading && !detail}
  <p class="state" aria-busy="true">Loading…</p>
{:else if !detail}
  <div class="state">
    <button class="backbtn" aria-label="Back" onclick={back}><Icon name="back" /></button>
    {#if failure === "offline"}
      <h1 class="section-title">You're offline</h1>
      <p>This album isn't downloaded, so it can't be shown right now.</p>
    {:else if failure === "notfound"}
      <h1 class="section-title">Album not found</h1>
    {:else}
      <h1 class="section-title">Couldn't load this album</h1>
      <button class="btn-secondary" onclick={() => load(id)}>Try again</button>
    {/if}
    <button class="btn-secondary" onclick={back}>Go back</button>
  </div>
{:else}
  <article>
    <div
      class="hero"
      style="background: linear-gradient(color-mix(in srgb, {headBg} 55%, var(--bg)), var(--bg))"
    >
      <div class="bar">
        <button class="iconbtn" aria-label="Back" onclick={back}><Icon name="back" /></button>
        <button class="iconbtn" aria-label="More options" onclick={() => (menu = true)}>
          <Icon name="more" size={22} />
        </button>
      </div>
      <div class="art">
        <Cover id={detail.id} title={detail.title} coverHash={detail.coverHash} size="full" />
      </div>
    </div>

    <div class="body">
      <h1 class="title">{detail.title}</h1>
      <p class="artist"><a href="/music/artists/{detail.albumArtist.id}">{detail.albumArtist.name}</a></p>
      <p class="meta">{meta}</p>
      <!-- Offline snapshots saved before genres existed have none. -->
      {#if !offline && (detail.genres ?? []).length > 0}
        <ul class="genres" aria-label="Genres">
          {#each detail.genres as g (g.id)}
            <li><a class="gchip" href={`/music/genres/${g.id}`}>{g.name}</a></li>
          {/each}
        </ul>
      {/if}

      <div class="actions">
        <button
          class="iconbtn"
          class:on={shuffleOn}
          aria-label={shuffleOn ? "Shuffle on" : "Shuffle off"}
          aria-pressed={shuffleOn}
          onclick={() => musicPlayer.toggleShuffle()}
        >
          <Icon name="shuffle" />
        </button>
        {#if showDownload}
          <DownloadButton kind="album" {detail} noun="album" />
        {/if}
        <button
          class="iconbtn"
          aria-label="Add album to playlist"
          disabled={offline}
          onclick={() => (addOpen = true)}
        >
          <Icon name="playlist-add" />
        </button>
        <SelectButton {sel} label="Select songs" />
        <span class="grow"></span>
        <button class="play" aria-label="Play album" onclick={playMain}>
          <Icon name="play" size={26} />
        </button>
      </div>
      <div class="pinrow"><PinToHome pin={{ type: "album", id: detail.id }} /></div>
      {#if showDownload}
        <DownloadNote kind="album" id={detail.id} {idle} fresh={live} />
      {:else}
        <p class="plain">{idle}</p>
      {/if}
    </div>

    <ol class="tracks">
      {#each rows as r (r.track.id)}
        {#if r.disc !== null}
          <li class="disc" aria-hidden="false">Disc {r.disc}</li>
        {/if}
        {@const cur = currentId === r.track.id}
        {@const ok = available(r.track)}
        {@const on = sel.has(r.track.id)}
        <li use:longpress={() => !sel.active && sel.enter(r.track.id)}>
          <button
            class="row"
            class:cur
            class:off={!ok && !sel.active}
            class:picked={sel.active && on}
            disabled={!ok && !sel.active}
            aria-current={cur ? "true" : undefined}
            aria-pressed={sel.active ? on : undefined}
            onclick={(e) => tap(r.track, e)}
          >
            {#if sel.active}<SelectMark {on} />{/if}
            <span class="n">{r.label}</span>
            <span class="name">{r.track.title}{cur ? " · playing" : ""}</span>
            <span class="len">{ok ? formatTrackTime(r.track.durationMs) : "Unavailable"}</span>
          </button>
          {#if !sel.active}
            <button class="more" aria-label="More options for {r.track.title}" onclick={() => openTrackMenu(r.track)}>
              <Icon name="more" size={20} />
            </button>
          {/if}
        </li>
      {/each}
    </ol>
  </article>

  <SelectionBar
    {sel}
    noun="song"
    ids={order}
    disabled={offline}
    onadd={() => (bulkOpen = true)}
    onplay={() => void playTracks(picked.filter(available))}
    likeIds={picked.map((t) => t.id)}
  />
  <AddToPlaylistSheet
    bind:open={bulkOpen}
    target={{
      kind: "tracks",
      trackIds: picked.map((t) => t.id),
      label: songCount(picked.length),
    }}
    onadded={() => sel.exit()}
  />

  <RowMenu
    bind:open={menu}
    title={detail.title}
    items={[
      {
        label: "Add to playlist",
        icon: "playlist-add",
        disabled: offline,
        onselect: () => (addOpen = true),
      },
      likeAllMenuItem(detail.tracks.map((t) => t.id)),
      radioMenuItem({ type: "album", id: detail.id }),
      { label: "Go to artist", icon: "album", onselect: toArtist },
    ]}
  />
  <AddToPlaylistSheet
    bind:open={addOpen}
    target={{ kind: "album", id: detail.id, title: detail.title }}
  />
  <RowMenu bind:open={trackMenu} title={menuTrack?.title ?? "More"} items={trackItems} />
  {#if menuTrack}
    <AddToPlaylistSheet bind:open={addTrackOpen} target={{ kind: "track", track: menuTrack }} />
  {/if}
{/if}

<style>
  .pinrow {
    margin-top: 8px;
  }
  .state {
    padding: 24px 16px;
    display: flex;
    flex-direction: column;
    gap: 12px;
    align-items: flex-start;
    color: var(--muted);
  }
  .backbtn,
  .iconbtn {
    width: 48px;
    height: 48px;
    display: flex;
    align-items: center;
    justify-content: center;
    color: var(--text-2);
    border-radius: 50%;
  }
  .iconbtn.on {
    color: var(--accent-text);
  }
  .iconbtn:disabled {
    opacity: 0.45;
  }
  .hero {
    padding: 8px 8px 8px;
    display: flex;
    flex-direction: column;
    align-items: center;
  }
  .bar {
    align-self: stretch;
    display: flex;
    justify-content: space-between;
  }
  .bar .iconbtn {
    color: var(--text);
  }
  .art {
    width: 220px;
    max-width: 70%;
    margin-top: 4px;
    box-shadow: 0 16px 40px rgba(0, 0, 0, 0.45);
    border-radius: 6px;
  }
  .body {
    padding: 12px 16px 0;
  }
  .title {
    font-family: var(--font-display);
    font-size: 24px;
    font-weight: 700;
    letter-spacing: -0.01em;
  }
  .artist {
    margin-top: 6px;
    font-size: 14px;
    color: var(--text-2);
  }
  .artist a {
    display: inline-flex;
    align-items: center;
    min-height: 44px;
    margin-block: -14px;
  }
  .meta {
    margin-top: 4px;
    font-size: 13px;
    color: var(--muted);
  }
  .genres {
    list-style: none;
    margin: 8px 0 0;
    padding: 0;
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }
  .gchip {
    display: inline-flex;
    align-items: center;
    min-height: 32px;
    padding: 0 12px;
    border-radius: 16px;
    background: var(--chip);
    color: var(--text-2);
    font-size: 12px;
    font-weight: 600;
  }
  .gchip:focus-visible {
    outline: 2px solid var(--accent);
  }
  .actions {
    display: flex;
    align-items: center;
    gap: 8px;
    margin-top: 14px;
  }
  .grow {
    flex: 1;
  }
  .play {
    width: 56px;
    height: 56px;
    border-radius: 50%;
    background: var(--accent);
    color: var(--on-accent);
    display: flex;
    align-items: center;
    justify-content: center;
    padding-left: 3px;
  }
  .plain {
    margin-top: 4px;
    font-size: 12px;
    color: var(--muted);
  }
  .tracks {
    list-style: none;
    margin: 12px 0 0;
    padding: 0 0 24px;
  }
  .disc {
    padding: 14px 16px 4px;
    font-size: 12px;
    font-weight: 700;
    letter-spacing: 0.04em;
    text-transform: uppercase;
    color: var(--muted);
  }
  .tracks li:not(.disc) {
    display: flex;
    align-items: center;
  }
  .more {
    width: 48px;
    height: 48px;
    flex: none;
    display: flex;
    align-items: center;
    justify-content: center;
    color: var(--muted);
  }
  .row {
    flex: 1;
    min-width: 0;
    width: 100%;
    display: flex;
    align-items: center;
    gap: 12px;
    padding: 0 16px;
    min-height: 52px;
    text-align: left;
    color: var(--text);
  }
  .row.cur {
    background: var(--surface);
    color: var(--accent-text);
  }
  .row.off {
    opacity: 0.5;
  }
  .row.picked {
    background: var(--surface);
  }
  .n {
    width: 28px;
    text-align: right;
    flex: none;
    font-size: 13px;
    color: var(--muted);
  }
  .name {
    flex: 1;
    min-width: 0;
    font-size: 14px;
    font-weight: 500;
  }
  .row.cur .name {
    font-weight: 700;
  }
  .len {
    font-size: 12px;
    color: var(--muted);
  }
  .title {
    overflow-wrap: anywhere;
  }

  /* Tablet: single column, larger art. */
  @media (min-width: 700px) {
    .art {
      width: 280px;
    }
  }

  /* Desktop: art + actions left, track list right. */
  @media (min-width: 1100px) {
    article {
      display: grid;
      grid-template-columns: 320px minmax(0, 1fr);
      grid-template-rows: auto auto 1fr;
      column-gap: 32px;
      align-items: start;
    }
    .hero {
      grid-column: 1;
      grid-row: 1;
    }
    .body {
      grid-column: 1;
      grid-row: 2;
    }
    .tracks {
      grid-column: 2;
      grid-row: 1 / span 3;
      margin-top: 8px;
    }
    .art {
      width: 100%;
      max-width: 304px;
    }
  }

  /* Classic: art card with the play button on its edge, square-ish track table. */
  :global(:root[data-theme="classic"]) .art {
    border-radius: var(--radius-card);
    box-shadow: var(--card-shadow);
  }
  :global(:root[data-theme="classic"]) .art :global(*) {
    border-radius: var(--radius-card);
  }
  :global(:root[data-theme="classic"]) .hero {
    background: none !important;
  }
  :global(:root[data-theme="classic"]) .title {
    font-weight: 400;
  }
  :global(:root[data-theme="classic"]) .artist a {
    color: var(--accent-text);
    text-decoration: none;
  }
  :global(:root[data-theme="classic"]) .tracks {
    background: var(--surface);
    border-radius: var(--radius-card);
    box-shadow: var(--card-shadow);
    padding-bottom: 0;
    overflow: hidden;
  }
  :global(:root[data-theme="classic"]) .tracks li + li .row,
  :global(:root[data-theme="classic"]) .tracks .disc + li .row {
    border-top: 1px solid var(--border);
  }
  :global(:root[data-theme="classic"]) .row.cur {
    background: color-mix(in srgb, var(--accent) 12%, var(--surface));
  }
  @media (min-width: 1100px) {
    :global(:root[data-theme="classic"]) .body {
      position: relative;
    }
    :global(:root[data-theme="classic"]) .play {
      position: absolute;
      top: -48px;
      right: 24px;
      box-shadow: 0 3px 8px rgba(0, 0, 0, 0.35);
    }
  }
</style>
