<script lang="ts">
import type { PlaylistSummary } from "@soundbucket/api";
import { untrack } from "svelte";
import { goto } from "$app/navigation";
import { ApiError, api } from "../api/client";
import { session } from "../auth/session.svelte";
import { formatAlbumLength, songCount } from "../format";
import { musicDownloads } from "../offline/music-downloads.svelte";
import Icon from "../ui/Icon.svelte";
import Sheet from "../ui/Sheet.svelte";
import { toast } from "../ui/toast.svelte";
import PlaylistTile from "./PlaylistTile.svelte";
import SmartPlaylistSheet from "./SmartPlaylistSheet.svelte";

const offline = $derived(session.offline);

let online = $state<PlaylistSummary[]>([]);
/** The Liked Songs system entry. Online only: offline the list is the downloaded playlists. */
let liked = $state<PlaylistSummary | null>(null);
let loading = $state(false);
let error = $state<string | null>(null);
let loaded = $state(false);

async function load() {
  loading = true;
  error = null;
  try {
    const all = (await api.playlists(undefined, { system: true })).playlists;
    liked = all.find((p) => p.kind === "liked") ?? null;
    online = all.filter((p) => p.kind !== "liked");
    loaded = true;
  } catch (err) {
    error =
      err instanceof ApiError && err.isNetwork
        ? "Can't reach the server."
        : "Couldn't load playlists.";
  } finally {
    loading = false;
  }
}

$effect(() => {
  void offline;
  if (!offline) untrack(() => void load());
});

const downloaded = $derived(musicDownloads.downloadedTracks().length > 0);
const shown = $derived<PlaylistSummary[]>(
  offline
    ? musicDownloads.downloadedPlaylists().map((p) => ({
        id: p.id,
        name: p.name,
        trackCount: p.trackCount,
        durationMs: p.durationMs,
        updatedAt: p.updatedAt,
        ...(p.kind ? { kind: p.kind } : {}),
      }))
    : online,
);
const empty = $derived(
  shown.length === 0 && !downloaded && !(liked && !offline) && !loading && !error,
);

let section = $state<HTMLElement | null>(null);
let { focus = false }: { focus?: boolean } = $props();
$effect(() => {
  if (focus && section) section.scrollIntoView?.({ block: "start" });
});

let smartOpen = $state(false);
let newOpen = $state(false);
let name = $state("");
let nameError = $state<string | null>(null);
let busy = $state(false);

function openNew() {
  name = "";
  nameError = null;
  newOpen = true;
}

async function create(e: Event) {
  e.preventDefault();
  const n = name.trim();
  if (!n || busy) return;
  busy = true;
  nameError = null;
  try {
    const p = await api.createPlaylist({ name: n });
    newOpen = false;
    toast.show(`Created ${p.name}`);
    await goto(`/music/playlists/${p.id}`);
  } catch (err) {
    nameError =
      err instanceof ApiError && err.code === "name_taken"
        ? "You already have a playlist with that name."
        : err instanceof ApiError && err.isNetwork
          ? "You're offline"
          : "Couldn't create the playlist.";
  } finally {
    busy = false;
  }
}
</script>

<section class="sec" aria-labelledby="pl-h" bind:this={section}>
  <h2 id="pl-h" class="section-title">Playlists</h2>
  <div class="grid" aria-label="Your playlists">
    {#if !offline}
      <button class="card" onclick={openNew}>
        <span class="new"><Icon name="plus" size={32} /></span>
        <span class="t">New playlist</span>
      </button>
    {/if}
    {#if !offline}
      <button class="card" onclick={() => (smartOpen = true)}>
        <span class="new"><Icon name="plus" size={32} /></span>
        <span class="t">New smart playlist</span>
      </button>
    {/if}
    {#if !offline && liked}
      <a class="card" href="/music/liked">
        <PlaylistTile name="Liked Songs" liked />
        <span class="t">Liked Songs</span>
        <span class="s">{songCount(liked.trackCount)}</span>
      </a>
    {/if}
    {#if downloaded}
      <a class="card" href="/music/playlists/downloaded">
        <PlaylistTile name="Downloaded" />
        <span class="t">Downloaded</span>
        <span class="s">On this phone</span>
      </a>
    {/if}
    {#each shown as p (p.id)}
      <a class="card" href={p.kind === "liked" ? "/music/liked" : `/music/playlists/${p.id}`}>
        <PlaylistTile
          name={p.name}
          liked={p.kind === "liked"}
          coverAlbumId={p.coverAlbumId}
          coverHash={p.coverHash}
        />
        <span class="t">{p.name}</span>
        <span class="s"
          >{p.kind === "smart" ? "Smart · " : ""}{songCount(p.trackCount)} · {formatAlbumLength(p.durationMs)}</span
        >
      </a>
    {/each}
  </div>

  {#if error}
    <div class="alert" role="alert"><Icon name="alert" size={20} />{error}</div>
    <button class="btn-secondary retry" onclick={load}>Try again</button>
  {:else if empty}
    <p class="empty">
      {offline
        ? "No downloaded playlists on this phone."
        : "No playlists yet. Make one from any album or song."}
    </p>
  {/if}
  {#if loading}<p class="empty" aria-busy="true">Loading…</p>{/if}
</section>

<SmartPlaylistSheet
  bind:open={smartOpen}
  onsaved={(p) => {
    void load();
    void goto(`/music/playlists/${p.id}`);
  }}
/>

<Sheet open={newOpen} title="New playlist" onclose={() => (newOpen = false)}>
  <form onsubmit={create}>
    <label class="lbl" for="np-name">Playlist name</label>
    <!-- svelte-ignore a11y_autofocus -->
    <input
      id="np-name"
      class="input"
      class:invalid={!!nameError}
      type="text"
      maxlength="100"
      autofocus
      autocomplete="off"
      bind:value={name}
    />
    {#if nameError}<p class="err" role="alert">{nameError}</p>{/if}
    <button type="submit" class="btn-primary create" disabled={busy || name.trim().length === 0}>
      Create
    </button>
  </form>
</Sheet>

<style>
  .sec {
    padding-top: 4px;
  }
  .section-title {
    margin: 16px 16px 0;
  }
  /* Fluid columns: 2 on a phone, as many as fit on a wide container. */
  .grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(150px, 1fr));
    gap: 20px 14px;
    padding: 12px 16px 0;
  }
  .card {
    display: flex;
    flex-direction: column;
    gap: 8px;
    min-width: 0;
    max-width: 220px;
    text-align: left;
  }
  @media (min-width: 700px) {
    .grid {
      grid-template-columns: repeat(auto-fill, minmax(176px, 1fr));
      gap: 24px 18px;
    }
    .card {
      max-width: none;
    }
  }
  .new {
    aspect-ratio: 1 / 1;
    border-radius: 6px;
    border: 2px dashed var(--dim);
    color: var(--accent-text);
    display: flex;
    align-items: center;
    justify-content: center;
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
  .empty {
    margin: 16px 16px 0;
    font-size: 13px;
    color: var(--muted);
  }
  .alert,
  .retry {
    margin: 12px 16px 0;
  }
  .lbl {
    display: block;
    margin: 8px 0 6px;
    font-size: 13px;
    color: var(--muted);
  }
  .err {
    margin: 8px 0 0;
    font-size: 13px;
    color: var(--danger-text);
  }
  .create {
    width: 100%;
    margin-top: 16px;
  }
</style>
