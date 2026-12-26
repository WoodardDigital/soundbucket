<script lang="ts">
import type { AlbumSummary, ArtistDetail } from "@soundbucket/api";
import { goto } from "$app/navigation";
import { page } from "$app/state";
import { ApiError, api } from "$lib/api/client";
import { session } from "$lib/auth/session.svelte";
import { albumCount, coverColors, songCount } from "$lib/format";
import PinToHome from "$lib/home/PinToHome.svelte";
import AddToPlaylistSheet from "$lib/music/AddToPlaylistSheet.svelte";
import AlbumCard from "$lib/music/AlbumCard.svelte";
import { RADIO_OFFLINE_HINT, startRadio } from "$lib/music/radio-menu";
import SelectButton from "$lib/music/SelectButton.svelte";
import SelectionBar from "$lib/music/SelectionBar.svelte";
import { Selection } from "$lib/music/selection.svelte";
import { musicDownloads } from "$lib/offline/music-downloads.svelte";
import Cover from "$lib/ui/Cover.svelte";
import Icon from "$lib/ui/Icon.svelte";

const id = $derived(page.params.id ?? "");

let detail = $state<ArtistDetail | null>(null);
let loading = $state(true);
let failure = $state<"offline" | "notfound" | "error" | null>(null);
let token = 0;

/** Offline: build the page from downloaded album snapshots only. */
function fromDownloads(artistId: string): ArtistDetail | null {
  const all = musicDownloads.downloadedAlbums();
  const albums = all.filter((a) => a.albumArtist.id === artistId);
  const appearsOn = all.filter(
    (a) =>
      a.albumArtist.id !== artistId &&
      a.tracks.some((t) => t.artists.some((x) => x.id === artistId)),
  );
  const name =
    albums[0]?.albumArtist.name ??
    appearsOn.flatMap((a) => a.tracks.flatMap((t) => t.artists)).find((x) => x.id === artistId)
      ?.name;
  if (!name) return null;
  const songs =
    albums.reduce((s, a) => s + a.tracks.length, 0) +
    appearsOn.reduce(
      (s, a) => s + a.tracks.filter((t) => t.artists.some((x) => x.id === artistId)).length,
      0,
    );
  const cover = [...albums, ...appearsOn].find((a) => a.coverHash);
  return {
    artist: {
      id: artistId,
      libraryId: (albums[0] ?? appearsOn[0])?.libraryId ?? "",
      name,
      albumCount: albums.length,
      trackCount: songs,
      ...(cover ? { coverAlbumId: cover.id, coverHash: cover.coverHash } : {}),
    },
    albums,
    appearsOn,
  };
}

async function load(artistId: string): Promise<void> {
  const mine = ++token;
  loading = true;
  failure = null;
  let d: ArtistDetail | null = null;
  if (session.offline) {
    d = fromDownloads(artistId);
    if (!d) failure = "offline";
  } else {
    try {
      d = await api.artist(artistId);
    } catch (err) {
      if (err instanceof ApiError && err.isNetwork) {
        d = fromDownloads(artistId);
        failure = d ? null : "offline";
      } else if (err instanceof ApiError && err.status === 404) {
        failure = "notfound";
      } else {
        failure = "error";
      }
    }
  }
  if (mine !== token) return;
  detail = d;
  loading = false;
}

$effect(() => {
  const artistId = id;
  if (artistId) void load(artistId);
});

function visible(list: AlbumSummary[]): AlbumSummary[] {
  return session.offline ? list.filter((a) => musicDownloads.isDownloaded("album", a.id)) : list;
}
const albums = $derived(detail ? visible(detail.albums) : []);
const appearsOn = $derived(detail ? visible(detail.appearsOn) : []);
const colors = $derived(coverColors(detail?.artist.name ?? ""));

// One selection spans both grids (the API takes 100 albums per request).
const sel = new Selection(100);
const everyAlbum = $derived([...albums, ...appearsOn]);
const order = $derived(everyAlbum.map((a) => a.id));
const picked = $derived(sel.pick(everyAlbum, (a) => a.id));
let bulkOpen = $state(false);

function back(): void {
  if (history.length > 1) history.back();
  else void goto("/music?tab=artists");
}
</script>

<svelte:head><title>{detail ? `${detail.artist.name} · SoundBucket` : "Artist · SoundBucket"}</title></svelte:head>

{#if loading && !detail}
  <p class="state" aria-busy="true">Loading…</p>
{:else if !detail}
  <div class="state">
    <button class="backbtn" aria-label="Back" onclick={back}><Icon name="back" /></button>
    {#if failure === "offline"}
      <h1 class="section-title">You're offline</h1>
      <p>This artist has no downloaded albums, so it can't be shown right now.</p>
    {:else if failure === "notfound"}
      <h1 class="section-title">Artist not found</h1>
    {:else}
      <h1 class="section-title">Couldn't load this artist</h1>
      <button class="btn-secondary" onclick={() => load(id)}>Try again</button>
    {/if}
    <button class="btn-secondary" onclick={back}>Go back</button>
  </div>
{:else}
  <article>
    <div class="hero" style="background: linear-gradient(color-mix(in srgb, {colors.bg} 55%, var(--bg)), var(--bg))">
      <button class="backbtn" aria-label="Back" onclick={back}><Icon name="back" /></button>
      {#if detail.artist.coverAlbumId && detail.artist.coverHash}
        <span class="avatar art" data-testid="artist-art" aria-hidden="true">
          <Cover
            id={detail.artist.coverAlbumId}
            title={detail.artist.name}
            coverHash={detail.artist.coverHash}
            size="full"
          />
        </span>
      {:else}
        <span class="avatar" style="background: {colors.bg}; color: {colors.fg}" aria-hidden="true">
          {detail.artist.name.slice(0, 1).toUpperCase()}
        </span>
      {/if}
      <h1 class="title">{detail.artist.name}</h1>
      <p class="meta">
        {albumCount(session.offline ? albums.length : detail.artist.albumCount)} · {songCount(
          detail.artist.trackCount,
        )}
      </p>
      <button
        class="btn-secondary"
        disabled={session.offline}
        title={session.offline ? RADIO_OFFLINE_HINT : undefined}
        onclick={() => detail && void startRadio({ type: "artist", id: detail.artist.id })}
      >
        <Icon name="radio" size={20} /> Start radio
      </button>
      <PinToHome pin={{ type: "artist", id: detail.artist.id }} />
    </div>

    <section aria-labelledby="albums-h">
      <div class="head">
        <h2 id="albums-h" class="section-title">Albums</h2>
        {#if everyAlbum.length > 0}<SelectButton {sel} />{/if}
      </div>
      {#if albums.length === 0}
        <p class="none">{session.offline ? "No downloaded albums." : "No albums."}</p>
      {:else}
        <ul class="grid">
          {#each albums as a (a.id)}
            <li><AlbumCard album={a} {sel} {order} /></li>
          {/each}
        </ul>
      {/if}
    </section>

    {#if appearsOn.length > 0}
      <section aria-labelledby="on-h">
        <h2 id="on-h" class="section-title">Appears on</h2>
        <ul class="grid">
          {#each appearsOn as a (a.id)}
            <li><AlbumCard album={a} {sel} {order} /></li>
          {/each}
        </ul>
      </section>
    {/if}
  </article>

  <SelectionBar
    {sel}
    noun="album"
    ids={order}
    disabled={session.offline}
    onadd={() => (bulkOpen = true)}
  />
  <AddToPlaylistSheet
    bind:open={bulkOpen}
    target={{
      kind: "albums",
      albumIds: picked.map((a) => a.id),
      label: picked.length === 1 ? "1 album" : `${picked.length} albums`,
    }}
    onadded={() => sel.exit()}
  />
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
  .backbtn {
    align-self: flex-start;
    width: 48px;
    height: 48px;
    display: flex;
    align-items: center;
    justify-content: center;
    border-radius: 50%;
    color: var(--text);
  }
  .hero {
    padding: 8px 8px 20px;
    display: flex;
    flex-direction: column;
    align-items: center;
  }
  .avatar {
    width: 112px;
    height: 112px;
    border-radius: 50%;
    display: flex;
    align-items: center;
    justify-content: center;
    font-family: var(--font-display);
    font-size: 48px;
    font-weight: 600;
    box-shadow: 0 16px 40px rgba(0, 0, 0, 0.45);
  }
  .avatar.art {
    display: block;
    overflow: hidden;
  }
  .title {
    margin-top: 14px;
    font-family: var(--font-display);
    font-size: 24px;
    font-weight: 700;
    text-align: center;
  }
  .meta {
    margin-top: 4px;
    font-size: 13px;
    color: var(--muted);
  }
  section {
    padding: 8px 16px 16px;
  }
  .head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
  }
  .grid {
    list-style: none;
    margin: 12px 0 0;
    padding: 0;
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 16px 12px;
  }
  .none {
    color: var(--muted);
    font-size: 14px;
    padding: 12px 0;
  }
  .title {
    overflow-wrap: anywhere;
  }

  @media (min-width: 700px) {
    .grid {
      grid-template-columns: repeat(auto-fill, minmax(176px, 1fr));
    }
  }

  /* Desktop: avatar + name left, album grids right. */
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
      grid-row: 1 / span 3;
      position: sticky;
      top: 16px;
    }
    section {
      grid-column: 2;
    }
    .avatar {
      width: 200px;
      height: 200px;
      font-size: 84px;
    }
  }

  :global(:root[data-theme="classic"]) .avatar {
    box-shadow: var(--card-shadow);
  }
</style>
