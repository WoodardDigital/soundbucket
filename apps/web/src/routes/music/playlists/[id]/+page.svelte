<script lang="ts">
import type { PlaylistDetail, TrackSummary } from "@soundbucket/api";
import { goto } from "$app/navigation";
import { page } from "$app/state";
import { ApiError, api } from "$lib/api/client";
import { session } from "$lib/auth/session.svelte";
import {
  artistsLine,
  coverColors,
  formatAlbumLength,
  formatTrackTime,
  songCount,
} from "$lib/format";
import PinToHome from "$lib/home/PinToHome.svelte";
import AddToPlaylistSheet from "$lib/music/AddToPlaylistSheet.svelte";
import DownloadButton from "$lib/music/detail/DownloadButton.svelte";
import DownloadNote from "$lib/music/detail/DownloadNote.svelte";
import { dropIndex, moveItem, orderPayload } from "$lib/music/detail/reorder";
import HeartButton from "$lib/music/HeartButton.svelte";
import { likeMenuItem } from "$lib/music/like-menu";
import { longpress } from "$lib/music/longpress";
import PlaylistCoverSheet from "$lib/music/PlaylistCoverSheet.svelte";
import PlaylistTile from "$lib/music/PlaylistTile.svelte";
import { playTracks } from "$lib/music/play";
import RowMenu from "$lib/music/RowMenu.svelte";
import { radioMenuItem, trackSeed } from "$lib/music/radio-menu";
import SelectButton from "$lib/music/SelectButton.svelte";
import SelectionBar from "$lib/music/SelectionBar.svelte";
import SelectMark from "$lib/music/SelectMark.svelte";
import SmartPlaylistSheet from "$lib/music/SmartPlaylistSheet.svelte";
import { Selection } from "$lib/music/selection.svelte";
import { musicDownloads } from "$lib/offline/music-downloads.svelte";
import { player } from "$lib/player/engine.svelte";
import { musicPlayer } from "$lib/player/music-engine.svelte";
import { playlistShareMenuItems, shareMenuItems } from "$lib/shares/menu";
import { playlistShareTarget, trackShareTarget } from "$lib/shares/targets";
import Cover from "$lib/ui/Cover.svelte";
import Icon from "$lib/ui/Icon.svelte";
import Sheet from "$lib/ui/Sheet.svelte";
import { toast } from "$lib/ui/toast.svelte";

const id = $derived(page.params.id ?? "");
const virtual = $derived(id === "downloaded");

// Raw: payloads are replaced, never mutated, so no deep proxies over every track.
let detail = $state.raw<PlaylistDetail | null>(null);
let live = $state.raw<PlaylistDetail | null>(null);
let loading = $state(true);
let failure = $state<"offline" | "notfound" | "error" | null>(null);
let token = 0;

let headerMenu = $state(false);
let rowMenu = $state(false);
let menuTrack = $state<TrackSummary | null>(null);
let addOpen = $state(false);
let addTrack = $state<TrackSummary | null>(null);
let coverOpen = $state(false);
let renameOpen = $state(false);
let renameText = $state("");
let renameError = $state<string | null>(null);
let deleteOpen = $state(false);
let busy = $state(false);

function virtualDetail(): PlaylistDetail {
  const tracks = musicDownloads.downloadedTracks();
  return {
    id: "downloaded",
    name: "Downloaded",
    trackCount: tracks.length,
    durationMs: tracks.reduce((s, t) => s + t.durationMs, 0),
    updatedAt: 0,
    createdAt: 0,
    unavailableCount: 0,
    unavailableIds: [],
    tracks,
  };
}

async function load(playlistId: string): Promise<void> {
  const mine = ++token;
  loading = true;
  failure = null;
  if (playlistId === "downloaded") {
    detail = virtualDetail();
    live = null;
    loading = false;
    return;
  }
  const snapshot = () =>
    (musicDownloads.recordOf("playlist", playlistId)?.snapshot as PlaylistDetail) ?? null;
  let d: PlaylistDetail | null = null;
  let fresh: PlaylistDetail | null = null;
  if (session.offline) {
    d = snapshot();
    if (!d) failure = "offline";
  } else {
    try {
      fresh = d = await api.playlist(playlistId);
    } catch (err) {
      if (err instanceof ApiError && err.isNetwork) {
        d = snapshot();
        failure = d ? null : "offline";
      } else if (err instanceof ApiError && err.status === 404) {
        d = snapshot();
        if (d) void musicDownloads.markGone("playlist", playlistId);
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
  const playlistId = id;
  if (playlistId) void load(playlistId);
});

const offline = $derived(session.offline);
/** A smart playlist: its songs come from rules, so there is no reorder, remove or add. */
const smart = $derived(detail?.kind === "smart");
const editable = $derived(!virtual && !offline && !smart);
const reshuffleable = $derived(smart && detail?.rules?.sort.field === "random");
const here = $derived(!!detail && musicPlayer.isCurrentContext("playlist", id));
const currentId = $derived(here ? (musicPlayer.current?.id ?? null) : null);
const shuffleOn = $derived(musicPlayer.shuffle);
const status = $derived(musicDownloads.statusOf("playlist", id));
const showDownload = $derived(
  !virtual && !!detail && (detail.tracks.some((t) => t.canDownload) || status !== "none"),
);
const tracks = $derived(detail?.tracks ?? []);
const headBg = $derived(coverColors(detail?.name ?? "").bg);

function available(t: TrackSummary): boolean {
  return !offline || musicDownloads.isTrackDownloaded(t.id);
}

// Multi-select, to add songs to another playlist (the API takes 500 songs per request).
const sel = new Selection(500);
const order = $derived(tracks.map((t) => t.id));
const picked = $derived(sel.pick(tracks, (t) => t.id));
let bulkOpen = $state(false);

$effect(() => sel.retain(order));

function tap(t: TrackSummary, e: MouseEvent): void {
  if (!sel.active) void playFrom(t);
  else if (!sel.click(order, t.id, e.shiftKey)) toast.show(`${sel.max} songs is the most at once`);
}

function ctx() {
  const d = detail as PlaylistDetail;
  return {
    type: "playlist" as const,
    id: d.id,
    name: d.name,
    tracks: d.tracks,
    virtual: virtual || undefined,
  };
}

async function playFrom(t: TrackSummary): Promise<void> {
  if (!detail || !available(t)) return;
  await musicPlayer.playContext(ctx(), t.id, { shuffle: musicPlayer.shuffle });
}

async function playMain(): Promise<void> {
  if (!detail || tracks.length === 0) return;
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

function needOnline(): boolean {
  if (offline) {
    toast.show("You're offline");
    return false;
  }
  return true;
}

// ---- rename / delete ------------------------------------------------------------------------
function openRename(): void {
  if (!needOnline() || !detail) return;
  renameText = detail.name;
  renameError = null;
  renameOpen = true;
}

async function submitRename(e: Event): Promise<void> {
  e.preventDefault();
  const name = renameText.trim();
  if (!detail || !name || busy) return;
  busy = true;
  try {
    const r = await api.renamePlaylist(detail.id, name);
    detail = { ...detail, name: r.name, updatedAt: r.updatedAt };
    renameOpen = false;
  } catch (err) {
    if (err instanceof ApiError && err.code === "name_taken")
      renameError = "You already have a playlist with that name.";
    else if (err instanceof ApiError && err.isNetwork) renameError = "You're offline";
    else renameError = "Couldn't rename. Try again.";
  } finally {
    busy = false;
  }
}

async function confirmDelete(): Promise<void> {
  if (!detail || busy) return;
  busy = true;
  try {
    await api.deletePlaylist(detail.id);
    deleteOpen = false;
    void goto("/music?tab=playlists", { replaceState: true });
  } catch {
    deleteOpen = false;
    toast.show("Couldn't delete the playlist");
  } finally {
    busy = false;
  }
}

// ---- smart playlists ------------------------------------------------------------------------
let rulesOpen = $state(false);
let smartBusy = $state(false);

function openRules(): void {
  if (needOnline()) rulesOpen = true;
}

async function reshuffle(): Promise<void> {
  if (!detail || smartBusy || !needOnline()) return;
  const pid = detail.id;
  smartBusy = true;
  try {
    await api.reshufflePlaylist(pid);
    if (id === pid) await load(pid);
    toast.show("Reshuffled");
  } catch {
    toast.show("Couldn't reshuffle. Try again.");
  } finally {
    smartBusy = false;
  }
}

/** Freeze the current result into a new ordinary playlist, then open it. */
async function saveAsPlaylist(): Promise<void> {
  if (!detail || smartBusy || !needOnline()) return;
  smartBusy = true;
  try {
    const p = await api.freezePlaylist(detail.id);
    toast.show(`Saved as ${p.name}`);
    await goto(`/music/playlists/${p.id}`);
  } catch (err) {
    toast.show(
      err instanceof ApiError && err.code === "playlist_limit"
        ? "You have reached the playlist limit."
        : err instanceof ApiError && err.code === "name_taken"
          ? "You already have a playlist with that name."
          : "Couldn't save as a playlist. Try again.",
    );
  } finally {
    smartBusy = false;
  }
}

// ---- remove with undo -----------------------------------------------------------------------
async function remove(t: TrackSummary): Promise<void> {
  if (!detail || !needOnline()) return;
  const before = detail;
  detail = {
    ...detail,
    tracks: detail.tracks.filter((x) => x.id !== t.id),
    trackCount: Math.max(0, detail.trackCount - 1),
    durationMs: Math.max(0, detail.durationMs - t.durationMs),
  };
  try {
    await api.removeFromPlaylist(before.id, t.id);
  } catch {
    detail = before;
    toast.show("Couldn't remove the song");
    return;
  }
  const pid = before.id;
  toast.show(`Removed ${t.title}`, {
    action: {
      label: "Undo",
      run: () => {
        void api
          .addToPlaylist(pid, { trackIds: [t.id] })
          .then(() => (id === pid ? load(pid) : undefined))
          .catch(() => toast.show("Couldn't undo"));
      },
    },
  });
}

// ---- reorder (online only) ------------------------------------------------------------------
let reordering = $state(false);

async function commitOrder(before: PlaylistDetail): Promise<void> {
  if (!detail) return;
  const current = detail;
  reordering = true;
  try {
    const res = await api.reorderPlaylist(
      current.id,
      orderPayload(current.tracks, current.unavailableIds),
    );
    detail = res;
    live = res;
  } catch (err) {
    if (err instanceof ApiError && err.code === "order_mismatch") {
      toast.show("The playlist changed. Reloaded.");
      await load(current.id);
    } else {
      detail = before;
      toast.show("Couldn't save the new order");
    }
  } finally {
    reordering = false;
  }
}

async function move(trackId: string, delta: number): Promise<void> {
  if (!detail || reordering || !needOnline()) return;
  const from = detail.tracks.findIndex((t) => t.id === trackId);
  const to = from + delta;
  if (from < 0 || to < 0 || to >= detail.tracks.length) return;
  const before = detail;
  detail = { ...detail, tracks: moveItem(detail.tracks, from, to) };
  await commitOrder(before);
}

let listEl = $state<HTMLOListElement | null>(null);
let dragId = $state<string | null>(null);
let dragStart: PlaylistDetail | null = null;

function onHandleDown(e: PointerEvent, t: TrackSummary): void {
  if (!editable || reordering || !detail) return;
  e.preventDefault();
  (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
  dragId = t.id;
  dragStart = detail;
}

function onHandleMove(e: PointerEvent): void {
  if (!dragId || !detail || !listEl) return;
  const rows = [...listEl.querySelectorAll<HTMLElement>("li[data-id]")];
  const mids = rows.map((r) => {
    const b = r.getBoundingClientRect();
    return b.top + b.height / 2;
  });
  const from = detail.tracks.findIndex((x) => x.id === dragId);
  const to = dropIndex(e.clientY, mids, from);
  if (from >= 0 && to !== from) detail = { ...detail, tracks: moveItem(detail.tracks, from, to) };
}

function onHandleUp(): void {
  if (!dragId) return;
  const before = dragStart;
  const changed =
    !!before && !!detail && before.tracks.some((t, i) => t.id !== detail?.tracks[i]?.id);
  dragId = null;
  dragStart = null;
  if (changed && before) void commitOrder(before);
}

function onHandleCancel(): void {
  if (dragStart) detail = dragStart;
  dragId = null;
  dragStart = null;
}

function onHandleKey(e: KeyboardEvent, t: TrackSummary): void {
  if (e.key === "ArrowUp" || e.key === "ArrowDown") {
    e.preventDefault();
    void move(t.id, e.key === "ArrowUp" ? -1 : 1);
  }
}

// ---- menus ----------------------------------------------------------------------------------
function openRowMenu(t: TrackSummary): void {
  menuTrack = t;
  rowMenu = true;
}

const rowItems = $derived.by(() => {
  const t = menuTrack;
  if (!t || !detail) return [];
  const i = detail.tracks.findIndex((x) => x.id === t.id);
  const items = [];
  if (editable) {
    items.push({
      label: "Remove from playlist",
      icon: "trash",
      danger: true,
      onselect: () => remove(t),
    });
  }
  items.push({
    label: "Add to another playlist",
    icon: "playlist-add",
    disabled: offline,
    onselect: () => {
      addTrack = t;
      addOpen = true;
    },
  });
  items.push(likeMenuItem(t.id));
  items.push(radioMenuItem(trackSeed(t.id)));
  items.push(...shareMenuItems(trackShareTarget(t)));
  items.push({
    label: "Go to album",
    icon: "album",
    onselect: () => void goto(`/music/albums/${t.albumId}`),
  });
  items.push({
    label: "Go to artist",
    icon: "album",
    onselect: () => void goto(`/music/artists/${t.albumArtist.id}`),
  });
  if (editable) {
    items.push({
      label: "Move up",
      icon: "arrow-up",
      disabled: i <= 0,
      onselect: () => move(t.id, -1),
    });
    items.push({
      label: "Move down",
      icon: "arrow-down",
      disabled: i < 0 || i >= detail.tracks.length - 1,
      onselect: () => move(t.id, 1),
    });
  }
  return items;
});

function back(): void {
  if (history.length > 1) history.back();
  else void goto("/music?tab=playlists");
}

const idle = "Streams from the server · tap the download icon to keep it offline";
</script>

<svelte:head><title>{detail ? `${detail.name} · SoundBucket` : "Playlist · SoundBucket"}</title></svelte:head>

{#if loading && !detail}
  <p class="state" aria-busy="true">Loading…</p>
{:else if !detail}
  <div class="state">
    <button class="backbtn" aria-label="Back" onclick={back}><Icon name="back" /></button>
    {#if failure === "offline"}
      <h1 class="section-title">You're offline</h1>
      <p>This playlist isn't downloaded, so it can't be shown right now.</p>
    {:else if failure === "notfound"}
      <h1 class="section-title">Playlist not found</h1>
    {:else}
      <h1 class="section-title">Couldn't load this playlist</h1>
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
        <button class="iconbtn lite" aria-label="Back" onclick={back}><Icon name="back" /></button>
        {#if !virtual}
          <button class="iconbtn lite" aria-label="More options" onclick={() => (headerMenu = true)}>
            <Icon name="more" size={22} />
          </button>
        {/if}
      </div>
      <div class="art">
        <PlaylistTile
          name={detail.name}
          coverAlbumId={detail.coverAlbumId}
          coverHash={detail.coverHash}
        />
      </div>
    </div>

    <div class="body">
      <h1 class="title">{detail.name}</h1>
      {#if smart}<span class="badge">Smart</span>{/if}
      <p class="meta">
        {songCount(detail.tracks.length)}{detail.tracks.length ? ` · ${formatAlbumLength(tracks.reduce((s, t) => s + t.durationMs, 0))}` : ""}
      </p>
      {#if detail.unavailableCount > 0}
        <p class="unavail">
          {detail.unavailableCount} unavailable. Some songs are not available right now. They'll return if the files come back.
        </p>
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
          <DownloadButton kind="playlist" {detail} noun="playlist" />
        {/if}
        {#if tracks.length > 0}<SelectButton {sel} label="Select songs" />{/if}
        <span class="grow"></span>
        <button class="play" aria-label="Play playlist" disabled={tracks.length === 0} onclick={playMain}>
          <Icon name="play" size={26} />
        </button>
      </div>
      <div class="smartbar">
        <PinToHome pin={{ type: "playlist", id }} />
      </div>
      {#if smart}
        <div class="smartbar">
          <button class="btn-secondary" disabled={offline} onclick={openRules}>Edit rules</button>
          {#if reshuffleable}
            <button class="btn-secondary" disabled={offline || smartBusy} onclick={reshuffle}>
              Reshuffle
            </button>
          {/if}
          <button class="btn-secondary" disabled={offline || smartBusy} onclick={saveAsPlaylist}>
            Save as playlist
          </button>
        </div>
      {/if}
      {#if showDownload}
        <DownloadNote kind="playlist" {id} {idle} fresh={live} />
      {/if}
    </div>

    {#if tracks.length === 0}
      <p class="none">
        {smart
          ? "No songs match these rules yet."
          : "Nothing here yet. Add songs from an album or the Songs tab."}
      </p>
    {:else}
      <ol class="tracks" bind:this={listEl}>
        {#each tracks as t (t.id)}
          {@const cur = currentId === t.id}
          {@const ok = available(t)}
          {@const on = sel.has(t.id)}
          <li
            data-id={t.id}
            class:dragging={dragId === t.id}
            class:picked={sel.active && on}
            use:longpress={() => !sel.active && !dragId && sel.enter(t.id)}
          >
            <button
              class="row"
              class:cur
              class:off={!ok && !sel.active}
              disabled={!ok && !sel.active}
              aria-current={cur ? "true" : undefined}
              aria-pressed={sel.active ? on : undefined}
              onclick={(e) => tap(t, e)}
            >
              {#if sel.active}<SelectMark {on} />{/if}
              <span class="thumb"><Cover id={t.albumId} title={t.albumTitle} coverHash={t.coverHash} /></span>
              <span class="txt">
                <span class="name">{t.title}{cur ? " · playing" : ""}</span>
                <span class="sub">{artistsLine(t.artists)} · {t.albumTitle}</span>
              </span>
              <span class="len">{ok ? formatTrackTime(t.durationMs) : "Unavailable"}</span>
            </button>
            {#if !sel.active && editable}
              <button
                class="handle"
                aria-label="Reorder {t.title}"
                title="Drag to reorder"
                disabled={reordering}
                onpointerdown={(e) => onHandleDown(e, t)}
                onpointermove={onHandleMove}
                onpointerup={onHandleUp}
                onpointercancel={onHandleCancel}
                onkeydown={(e) => onHandleKey(e, t)}
              >
                <Icon name="drag" size={20} />
              </button>
            {/if}
            {#if !sel.active}
              <HeartButton trackId={t.id} />
              <button class="more" aria-label="More options for {t.title}" onclick={() => openRowMenu(t)}>
                <Icon name="more" size={20} />
              </button>
            {/if}
          </li>
        {/each}
      </ol>
    {/if}
  </article>

  <RowMenu
    bind:open={headerMenu}
    title={detail.name}
    items={[
      { label: "Rename", icon: "edit", disabled: offline, onselect: openRename },
      ...(detail && !virtual
        ? playlistShareMenuItems(playlistShareTarget(detail, detail.tracks, detail.tracks.length))
        : []),
      {
        label: "Choose cover",
        icon: "album",
        disabled: offline,
        onselect: () => {
          if (needOnline()) coverOpen = true;
        },
      },
      {
        label: "Delete playlist",
        icon: "trash",
        danger: true,
        disabled: offline,
        onselect: () => {
          if (needOnline()) deleteOpen = true;
        },
      },
    ]}
  />
  <RowMenu bind:open={rowMenu} title={menuTrack?.title} items={rowItems} />
  <AddToPlaylistSheet
    bind:open={addOpen}
    target={addTrack ? { kind: "track", track: addTrack } : null}
  />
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

  {#if smart}
    <SmartPlaylistSheet
      bind:open={rulesOpen}
      playlist={{ id: detail.id, name: detail.name, rules: detail.rules }}
      onsaved={() => void load(id)}
    />
  {/if}

  <PlaylistCoverSheet
    bind:open={coverOpen}
    playlistId={detail.id}
    coverAlbumId={detail.coverAlbumId}
    tracks={detail.tracks}
    onchosen={(p) =>
      detail &&
      (detail = {
        ...detail,
        coverAlbumId: p.coverAlbumId ?? null,
        coverHash: p.coverHash ?? null,
        updatedAt: p.updatedAt,
      })}
  />

  <Sheet open={renameOpen} title="Rename playlist" onclose={() => (renameOpen = false)}>
    <form onsubmit={submitRename}>
      <label class="lbl" for="pl-name">Name</label>
      <input
        id="pl-name"
        class="input"
        maxlength="100"
        bind:value={renameText}
        aria-invalid={renameError ? "true" : undefined}
      />
      {#if renameError}<p class="err" role="alert">{renameError}</p>{/if}
      <div class="confirmrow">
        <button type="button" class="btn-secondary" onclick={() => (renameOpen = false)}>Cancel</button>
        <button type="submit" class="btn-primary save" disabled={busy || !renameText.trim()}>Save</button>
      </div>
    </form>
  </Sheet>

  <Sheet open={deleteOpen} title="Delete playlist?" onclose={() => (deleteOpen = false)}>
    <p class="confirm">"{detail.name}" will be deleted. The songs stay in your library.</p>
    <div class="confirmrow">
      <button class="btn-secondary" onclick={() => (deleteOpen = false)}>Cancel</button>
      <button class="btn-danger" disabled={busy} onclick={confirmDelete}>Delete</button>
    </div>
  </Sheet>
{/if}

<style>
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
  .iconbtn.lite {
    color: var(--text);
  }
  .iconbtn.on {
    color: var(--accent-text);
  }
  .hero {
    padding: 8px;
    display: flex;
    flex-direction: column;
    align-items: center;
  }
  .bar {
    align-self: stretch;
    display: flex;
    justify-content: space-between;
    min-height: 48px;
  }
  .art {
    width: 200px;
    max-width: 65%;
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
    overflow-wrap: anywhere;
  }
  .meta {
    margin-top: 4px;
    font-size: 13px;
    color: var(--muted);
  }
  .badge {
    display: inline-block;
    margin-top: 6px;
    padding: 2px 10px;
    border-radius: 12px;
    background: var(--chip);
    color: var(--accent-text);
    font-size: 12px;
    font-weight: 700;
  }
  .smartbar {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    margin-top: 14px;
  }
  .smartbar :global(.btn-secondary) {
    height: 40px;
    padding: 0 14px;
    font-size: 14px;
  }
  .unavail {
    margin-top: 6px;
    font-size: 12px;
    color: var(--muted);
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
  .play:disabled {
    opacity: 0.45;
  }
  .none {
    color: var(--muted);
    font-size: 14px;
    padding: 24px 16px;
  }
  .tracks {
    list-style: none;
    margin: 12px 0 0;
    padding: 0 0 24px;
  }
  li {
    display: flex;
    align-items: center;
    padding-right: 4px;
  }
  li.picked {
    background: var(--surface);
  }
  li.dragging {
    background: var(--chip);
    box-shadow: 0 4px 16px rgba(0, 0, 0, 0.4);
  }
  .row {
    flex: 1;
    min-width: 0;
    display: flex;
    align-items: center;
    gap: 12px;
    padding: 0 8px 0 16px;
    min-height: 56px;
    text-align: left;
    color: var(--text);
  }
  .row.cur {
    color: var(--accent-text);
  }
  .row.off {
    opacity: 0.5;
  }
  .thumb {
    width: 40px;
    flex: none;
  }
  .txt {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .name,
  .sub {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .name {
    font-size: 14px;
    font-weight: 500;
  }
  .row.cur .name {
    font-weight: 700;
  }
  .sub {
    font-size: 12px;
    color: var(--muted);
  }
  .len {
    font-size: 12px;
    color: var(--muted);
  }
  .handle,
  .more {
    width: 44px;
    height: 48px;
    display: flex;
    align-items: center;
    justify-content: center;
    color: var(--muted);
    flex: none;
  }
  .handle {
    touch-action: none;
    cursor: grab;
  }
  .lbl {
    display: block;
    font-size: 13px;
    color: var(--muted);
    margin: 8px 0 6px;
  }
  .err {
    color: var(--danger-text);
    font-size: 13px;
    margin: 8px 0 0;
  }
  .confirm {
    color: var(--text-2);
    font-size: 14px;
    margin: 8px 0 16px;
  }
  .confirmrow {
    display: flex;
    gap: 12px;
    justify-content: flex-end;
    margin-top: 16px;
  }
  .save {
    width: auto;
    height: 48px;
    padding: 0 24px;
  }

  @media (min-width: 700px) {
    .art {
      width: 240px;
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
    .tracks,
    .none {
      grid-column: 2;
      grid-row: 1 / span 3;
      margin-top: 8px;
    }
    .art {
      width: 100%;
      max-width: 304px;
    }
  }

  :global(:root[data-theme="classic"]) .art {
    border-radius: var(--radius-card);
    box-shadow: var(--card-shadow);
  }
  :global(:root[data-theme="classic"]) .tracks {
    background: var(--surface);
    border-radius: var(--radius-card);
    box-shadow: var(--card-shadow);
    padding-bottom: 0;
    overflow: hidden;
  }
  :global(:root[data-theme="classic"]) .tracks li + li {
    border-top: 1px solid var(--border);
  }
</style>
