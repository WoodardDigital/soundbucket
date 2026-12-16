<script lang="ts">
import type { AlbumDetail, PlaylistDetail } from "@soundbucket/api";
import { onMount } from "svelte";
import { ApiError, api } from "$lib/api/client";
import { session } from "$lib/auth/session.svelte";
import { formatBytes, trackCount } from "$lib/format";
import { LIKED_ID, loadLikedDetail } from "$lib/music/liked-detail";
import PlaylistTile from "$lib/music/PlaylistTile.svelte";
import { downloads } from "$lib/offline/downloads.svelte";
import {
  REMOVE_FINISHED_OPTIONS,
  type RemoveFinishedSetting,
} from "$lib/offline/episode-downloads";
import { episodeDownloads } from "$lib/offline/episode-downloads.svelte";
import type { DownloadRecord, EpisodeDownloadRecord, MusicDownloadRecord } from "$lib/offline/idb";
import { musicDownloads } from "$lib/offline/music-downloads.svelte";
import { removeDownloadByHand } from "$lib/podcasts/actions";
import { snapshotIsStale } from "$lib/podcasts/format";
import { isSermonLibrary } from "$lib/sermons";
import Cover from "$lib/ui/Cover.svelte";
import Icon from "$lib/ui/Icon.svelte";
import ProgressBar from "$lib/ui/ProgressBar.svelte";
import Sheet from "$lib/ui/Sheet.svelte";

onMount(() => {
  void downloads.refreshStorage();
  void checkFresh();
  void checkEpisodes();
});

/** Stale episode snapshots are refreshed when online; a 404 keeps the copy and says it is gone. */
async function checkEpisodes(): Promise<void> {
  if (session.offline) return;
  for (const r of episodeDownloads.completed.filter((x) => snapshotIsStale(x)).slice(0, 20)) {
    try {
      const d = await api.episode(r.episodeId);
      await episodeDownloads.updateSnapshot(d, r.snapshot.showTitle, r.snapshot.coverHash);
    } catch (err) {
      if (err instanceof ApiError && err.status === 404)
        void episodeDownloads.markGone(r.episodeId);
    }
  }
}

/** Newer server versions of downloaded albums and playlists, by record key. Online only, best effort. */
let fresh = $state<Record<string, AlbumDetail | PlaylistDetail>>({});

async function checkFresh(): Promise<void> {
  if (session.offline) return;
  for (const r of [...musicDownloads.completed]) {
    try {
      const d =
        r.kind === "album"
          ? await api.album(r.targetId)
          : r.targetId === LIKED_ID
            ? await loadLikedDetail()
            : await api.playlist(r.targetId);
      fresh[mkey(r)] = d;
    } catch (err) {
      if (err instanceof ApiError && err.status === 404)
        void musicDownloads.markGone(r.kind, r.targetId);
    }
  }
}

const mkey = (r: MusicDownloadRecord) => `${r.kind}:${r.targetId}`;
const stale = (r: MusicDownloadRecord) => {
  const f = fresh[mkey(r)];
  return !!f && musicDownloads.isStale(r.kind, f);
};
const titleOf = (r: MusicDownloadRecord) =>
  "title" in r.snapshot ? r.snapshot.title : r.snapshot.name;
const albumArtist = (r: MusicDownloadRecord) =>
  "albumArtist" in r.snapshot ? r.snapshot.albumArtist.name : "";
function musicLine(r: MusicDownloadRecord): string {
  const parts = [albumArtist(r), trackCount(r.files.length), formatBytes(r.bytesTotal)];
  return parts.filter(Boolean).join(" · ");
}
const musicDone = $derived(musicDownloads.completed);
const albumsDone = $derived(musicDone.filter((r) => r.kind === "album"));
const playlistsDone = $derived(musicDone.filter((r) => r.kind === "playlist"));
const musicActive = $derived(musicDownloads.active);
let confirmMusic = $state<MusicDownloadRecord | null>(null);

function musicStatusText(r: MusicDownloadRecord): string {
  const p = musicDownloads.progressOf(r.kind, r.targetId);
  const sizes =
    p.bytesTotal > 0 ? `${formatBytes(p.bytesDone)} of ${formatBytes(p.bytesTotal)}` : "";
  const tracks = `${p.tracksDone} of ${p.tracksTotal} tracks`;
  const st = musicDownloads.statusOf(r.kind, r.targetId);
  if (st === "error") return r.error || "Download failed";
  const detail = sizes ? `${tracks} · ${sizes}` : tracks;
  if (r.note) return `${r.note} · ${detail}`;
  if (st === "paused") return `Paused · ${detail}`;
  if (st === "queued") return "Waiting to start";
  return detail;
}
async function removeMusic() {
  const r = confirmMusic;
  confirmMusic = null;
  if (r) await run(() => musicDownloads.remove(r.kind, r.targetId));
}

const epDone = $derived(episodeDownloads.completed);
const epActive = $derived(episodeDownloads.active);
let confirmEp = $state<EpisodeDownloadRecord | null>(null);
const epTitle = (r: EpisodeDownloadRecord) => r.snapshot.episode.title;
const epMark = (r: EpisodeDownloadRecord) => r.snapshot.showTitle;

function epStatusText(r: EpisodeDownloadRecord): string {
  const p = episodeDownloads.progressOf(r.episodeId);
  const sizes =
    p.bytesTotal > 0 ? `${formatBytes(p.bytesDone)} of ${formatBytes(p.bytesTotal)}` : "";
  if (r.status === "preparing") return "Preparing audio";
  if (r.status === "error") return r.error || "Download failed";
  if (r.note) return sizes ? `${r.note} · ${sizes}` : r.note;
  if (r.status === "paused") return sizes ? `Paused · ${sizes}` : "Paused";
  if (r.status === "queued") return "Waiting to start";
  return sizes || "Starting";
}
function epLine(r: EpisodeDownloadRecord): string {
  return [epMark(r), formatBytes(r.bytesTotal || r.file.size), r.auto ? "Auto" : ""]
    .filter(Boolean)
    .join(" · ");
}
async function removeEp() {
  const r = confirmEp;
  confirmEp = null;
  if (r) await run(() => removeDownloadByHand(r.episodeId));
}
const finishedNote = $derived(
  {
    never: "Finished episodes stay until you remove them.",
    now: "Finished episodes are removed from this phone right after you finish them.",
    "1d": "Finished episodes are removed from this phone a day after you finish them.",
    "7d": "Finished episodes are removed from this phone a week after you finish them.",
  }[episodeDownloads.removeFinished],
);

const used = $derived(
  downloads.totalBytes + musicDownloads.totalBytes + episodeDownloads.totalBytes,
);
const quota = $derived(downloads.storage?.quota ?? 0);
const usedPct = $derived(quota > 0 ? Math.min(100, (used / quota) * 100) : 0);
const quotaLine = $derived(quota > 0 ? `of ${formatBytes(quota)} available` : "");
const barAria = $derived(
  quota > 0
    ? `${formatBytes(used)} of ${formatBytes(quota)} used by downloads`
    : `${formatBytes(used)} used by downloads`,
);
const active = $derived(downloads.active);
const sumBytes = (rows: { bytesTotal: number }[]) => rows.reduce((n, r) => n + r.bytesTotal, 0);
const done = $derived(
  downloads.completed.filter(
    (r) => !isSermonLibrary((r.detail as { libraryId: string }).libraryId),
  ),
);
const sermonsDone = $derived(
  downloads.completed.filter((r) => isSermonLibrary((r.detail as { libraryId: string }).libraryId)),
);
const empty = $derived(
  active.length === 0 &&
    done.length === 0 &&
    musicActive.length === 0 &&
    musicDone.length === 0 &&
    epActive.length === 0 &&
    epDone.length === 0,
);

let confirmItem = $state<DownloadRecord | null>(null);
let confirmAll = $state(false);
let failure = $state<string | null>(null);

function pctOf(r: DownloadRecord): number {
  return downloads.progressOf(r.itemId).pct;
}

function statusText(r: DownloadRecord): string {
  const p = downloads.progressOf(r.itemId);
  const sizes =
    p.bytesTotal > 0 ? `${formatBytes(p.bytesDone)} of ${formatBytes(p.bytesTotal)}` : "";
  const st = downloads.statusOf(r.itemId);
  if (st === "error") return r.error || "Download failed";
  if (r.note) return sizes ? `${r.note} · ${sizes}` : r.note;
  if (st === "paused") return sizes ? `Paused · ${sizes}` : "Paused";
  if (st === "queued") return "Waiting to start";
  return sizes || "Starting";
}

async function run(fn: () => Promise<unknown> | unknown) {
  failure = null;
  try {
    await fn();
  } catch {
    failure = "That didn't work. Try again.";
  }
}

async function removeOne() {
  const r = confirmItem;
  confirmItem = null;
  if (r) await run(() => downloads.remove(r.itemId));
}
async function removeEverything() {
  confirmAll = false;
  await run(async () => {
    await downloads.removeAll();
    await musicDownloads.removeAll();
    await episodeDownloads.removeAll();
  });
}
</script>

<svelte:head><title>Downloads · SoundBucket</title></svelte:head>

<div class="page">
<div class="top">
  <a href="/library" class="back" aria-label="Back to Library"><Icon name="back" /></a>
  <h1>Downloads</h1>
</div>

<section class="card storage" aria-label="Storage">
  <div class="used">
    <span class="big">{formatBytes(used)}</span>
    <span class="s">{quotaLine}</span>
  </div>
  <div class="track" role="img" aria-label={barAria}>
    <div style="width: {usedPct}%"></div>
  </div>
  <p class="s help">
    Used by SoundBucket on this phone. Downloads are stored in the browser and only play offline on
    this device.
  </p>
  <p class="s persist">
    {downloads.persisted ? "Storage protected" : "Storage may be cleared by the browser"}
  </p>
</section>

<section class="card settings">
  <div class="srow">
    <span class="txt">
      <span class="t" id="wifi-label">Download over Wi-Fi only</span>
      <span class="s">Mobile data is never used for downloads</span>
    </span>
    <button
      class="switch"
      role="switch"
      aria-checked={downloads.wifiOnly}
      aria-labelledby="wifi-label"
      onclick={() => {
        const v = !downloads.wifiOnly;
        downloads.setWifiOnly(v);
        musicDownloads.setWifiOnly(v);
        episodeDownloads.setWifiOnly(v);
      }}
    >
      <span class="sw" class:on={downloads.wifiOnly}><span class="knob"></span></span>
    </button>
  </div>
  <div class="srow fin">
    <span class="txt">
      <label class="t" for="rm-finished">Remove finished podcast episodes</label>
      <span class="s">{finishedNote}</span>
    </span>
    <select
      id="rm-finished"
      class="sel"
      value={episodeDownloads.removeFinished}
      onchange={(e) => void episodeDownloads.setRemoveFinished(e.currentTarget.value as RemoveFinishedSetting)}
    >
      {#each REMOVE_FINISHED_OPTIONS as o (o.value)}<option value={o.value}>{o.label}</option>{/each}
    </select>
  </div>
  <p class="s hint">
    If your browser can't tell, downloads are allowed. {downloads.bgSupported
      ? "Downloads continue in the background."
      : "Downloads continue while SoundBucket is open."}
  </p>
</section>

{#if failure}<p class="alert msg" role="alert">{failure}</p>{/if}

{#if active.length > 0}
  <h2 class="section-title sec">Downloading</h2>
  <ul class="items" aria-label="Downloading">
    {#each active as r (r.itemId)}
      {@const st = downloads.statusOf(r.itemId)}
      <li class="item">
        <div class="cov"><Cover id={r.itemId} title={r.detail.title} coverHash={r.detail.coverHash} /></div>
        <div class="body">
          <span class="name">{r.detail.title}</span>
          <ProgressBar pct={pctOf(r)} label={`Downloading ${r.detail.title}`} height={4} track="var(--border)" />
          <span class="s" class:err={st === "error"} role={st === "error" ? "alert" : undefined}>
            {statusText(r)}
          </span>
          <span class="tag">{r.via === "bgfetch" ? "In background" : "In app"}</span>
        </div>
        <div class="acts">
          {#if st === "error"}
            <button class="retry" onclick={() => run(() => downloads.resume(r.itemId))}>Retry</button>
          {:else if r.via === "foreground"}
            {#if st === "paused"}
              <button class="ib" aria-label={`Resume download of ${r.detail.title}`} onclick={() => run(() => downloads.resume(r.itemId))}><Icon name="play" size={20} /></button>
            {:else}
              <button class="ib" aria-label={`Pause download of ${r.detail.title}`} onclick={() => run(() => downloads.pause(r.itemId))}><Icon name="pause" size={20} /></button>
            {/if}
          {/if}
          <button class="ib" aria-label={`Cancel download of ${r.detail.title}`} onclick={() => run(() => downloads.cancel(r.itemId))}><Icon name="close" /></button>
        </div>
      </li>
    {/each}
  </ul>
{/if}

{#snippet doneList(rows: typeof done, label: string)}
  <ul class="items" aria-label={label}>
    {#each rows as r (r.itemId)}
      <li class="item">
        <div class="cov"><Cover id={r.itemId} title={r.detail.title} coverHash={r.detail.coverHash} /></div>
        <div class="body">
          <span class="name">{r.detail.title}</span>
          <span class="s">{formatBytes(r.bytesTotal)}</span>
          {#if r.gone}<span class="s gone">No longer on the server</span>{/if}
        </div>
        <div class="acts">
          <button class="ib" aria-label={`Remove download of ${r.detail.title}`} onclick={() => (confirmItem = r)}><Icon name="trash" size={18} /></button>
        </div>
      </li>
    {/each}
  </ul>
{/snippet}

{#if done.length > 0}
  <h2 class="section-title sec head">
    <span>Audiobooks</span><span class="tot">{formatBytes(sumBytes(done))}</span>
  </h2>
  {@render doneList(done, "Audiobooks")}
{/if}

{#if sermonsDone.length > 0}
  <h2 class="section-title sec head">
    <span>Sermons</span><span class="tot">{formatBytes(sumBytes(sermonsDone))}</span>
  </h2>
  {@render doneList(sermonsDone, "Sermons")}
{/if}

{#if musicActive.length > 0}
  <h2 class="section-title sec">Downloading music</h2>
  <ul class="items" aria-label="Downloading music">
    {#each musicActive as r (mkey(r))}
      {@const st = musicDownloads.statusOf(r.kind, r.targetId)}
      <li class="item">
        <div class="cov">
          {#if r.kind === "album"}
            <Cover id={r.targetId} title={titleOf(r)} coverHash={(r.snapshot as AlbumDetail).coverHash} />
          {:else}
            <PlaylistTile
              name={titleOf(r)}
              coverAlbumId={(r.snapshot as PlaylistDetail).coverAlbumId}
              coverHash={(r.snapshot as PlaylistDetail).coverHash}
            />
          {/if}
        </div>
        <div class="body">
          <span class="name">{titleOf(r)}</span>
          <ProgressBar pct={musicDownloads.progressOf(r.kind, r.targetId).pct} label={`Downloading ${titleOf(r)}`} height={4} track="var(--border)" />
          <span class="s" class:err={st === "error"} role={st === "error" ? "alert" : undefined}>
            {musicStatusText(r)}
          </span>
          <span class="tag">{r.via === "bgfetch" ? "In background" : "In app"}</span>
        </div>
        <div class="acts">
          {#if st === "error"}
            <button class="retry" onclick={() => run(() => musicDownloads.resume(r.kind, r.targetId))}>Retry</button>
          {:else if r.via === "foreground"}
            {#if st === "paused"}
              <button class="ib" aria-label={`Resume download of ${titleOf(r)}`} onclick={() => run(() => musicDownloads.resume(r.kind, r.targetId))}><Icon name="play" size={20} /></button>
            {:else}
              <button class="ib" aria-label={`Pause download of ${titleOf(r)}`} onclick={() => run(() => musicDownloads.pause(r.kind, r.targetId))}><Icon name="pause" size={20} /></button>
            {/if}
          {/if}
          <button class="ib" aria-label={`Cancel download of ${titleOf(r)}`} onclick={() => run(() => musicDownloads.cancel(r.kind, r.targetId))}><Icon name="close" /></button>
        </div>
      </li>
    {/each}
  </ul>
{/if}

{#each [{ label: "Albums", rows: albumsDone }, { label: "Playlists", rows: playlistsDone }] as group (group.label)}
  {#if group.rows.length > 0}
    <h2 class="section-title sec head">
      <span>{group.label}</span>
      <span class="tot">{trackCount(group.rows.reduce((n, r) => n + r.files.length, 0))}</span>
    </h2>
    <ul class="items" aria-label={group.label}>
      {#each group.rows as r (mkey(r))}
        <li class="item">
          <div class="cov">
            {#if r.kind === "album"}
              <Cover id={r.targetId} title={titleOf(r)} coverHash={(r.snapshot as AlbumDetail).coverHash} />
            {:else}
              <PlaylistTile
                name={titleOf(r)}
                coverAlbumId={(r.snapshot as PlaylistDetail).coverAlbumId}
                coverHash={(r.snapshot as PlaylistDetail).coverHash}
              />
            {/if}
          </div>
          <div class="body">
            <span class="name">{titleOf(r)}</span>
            <span class="s">{musicLine(r)}</span>
            {#if r.gone}<span class="s gone">No longer on the server</span>{/if}
            {#if stale(r)}
              <span class="s gone">{r.kind === "playlist" ? "Playlist changed. Update to match." : "Album changed. Update to match."}</span>
            {/if}
          </div>
          <div class="acts">
            {#if stale(r)}
              <button class="retry" aria-label={`Update download of ${titleOf(r)}`} onclick={() => run(() => musicDownloads.update(r.kind, fresh[mkey(r)] as AlbumDetail | PlaylistDetail))}>Update</button>
            {/if}
            <button class="ib" aria-label={`Remove download of ${titleOf(r)}`} onclick={() => (confirmMusic = r)}><Icon name="trash" size={18} /></button>
          </div>
        </li>
      {/each}
    </ul>
  {/if}
{/each}

{#if epActive.length > 0}
  <h2 class="section-title sec">Downloading podcast episodes</h2>
  <ul class="items" aria-label="Downloading podcast episodes">
    {#each epActive as r (r.episodeId)}
      {@const st = r.status}
      <li class="item">
        <div class="cov"><Cover id={r.snapshot.episode.podcastId} title={epMark(r)} coverHash={r.snapshot.coverHash} /></div>
        <div class="body">
          <span class="name">{epTitle(r)}</span>
          <ProgressBar pct={episodeDownloads.progressOf(r.episodeId).pct} label={`Downloading ${epTitle(r)}`} height={4} track="var(--border)" />
          <span class="s" class:err={st === "error"} role={st === "error" ? "alert" : undefined}>{epStatusText(r)}</span>
          <span class="tag">{st === "preparing" ? "Preparing audio" : r.via === "bgfetch" ? "In background" : "In app"}</span>
        </div>
        <div class="acts">
          {#if st === "error" && r.note !== "unsupported_audio_codec"}
            <button class="retry" onclick={() => run(() => episodeDownloads.retry(r.episodeId))}>Retry</button>
          {/if}
          <button class="ib" aria-label={`Cancel download of ${epTitle(r)}`} onclick={() => run(() => st === "error" ? episodeDownloads.remove(r.episodeId) : episodeDownloads.cancel(r.episodeId))}><Icon name="close" /></button>
        </div>
      </li>
    {/each}
  </ul>
{/if}

{#if epDone.length > 0}
  <h2 class="section-title sec head">
    <span>Podcast episodes</span><span class="tot">{formatBytes(episodeDownloads.totalBytes)}</span>
  </h2>
  <ul class="items" aria-label="Podcast episodes">
    {#each epDone as r (r.episodeId)}
      <li class="item">
        <div class="cov"><Cover id={r.snapshot.episode.podcastId} title={epMark(r)} coverHash={r.snapshot.coverHash} /></div>
        <div class="body">
          <span class="name">{epTitle(r)}</span>
          <span class="s">{epLine(r)}</span>
          {#if r.gone}<span class="s gone">No longer on the server</span>{/if}
        </div>
        <div class="acts">
          <button class="ib" aria-label={`Remove download of ${epTitle(r)}`} onclick={() => (confirmEp = r)}><Icon name="trash" size={18} /></button>
        </div>
      </li>
    {/each}
  </ul>
{/if}

{#if empty}
  <p class="empty">
    Nothing is downloaded. Use the download icon on a book, album, playlist or episode to keep it on this phone.
  </p>
{:else}
  <div class="all">
    <button class="btn-danger" onclick={() => (confirmAll = true)}>Remove all downloads</button>
  </div>
{/if}
</div>

<Sheet open={confirmItem !== null} title="Remove download?" onclose={() => (confirmItem = null)}>
  <p class="s p">
    {confirmItem?.detail.title} will be deleted from this phone. You can download it again later.
  </p>
  <div class="btns">
    <button class="btn-secondary" onclick={() => (confirmItem = null)}>Keep it</button>
    <button class="btn-danger" onclick={removeOne}>Remove</button>
  </div>
</Sheet>

<Sheet open={confirmEp !== null} title="Remove download?" onclose={() => (confirmEp = null)}>
  <p class="s p">
    {confirmEp ? epTitle(confirmEp) : ""} will be deleted from this phone. You can download it again later.
  </p>
  <div class="btns">
    <button class="btn-secondary" onclick={() => (confirmEp = null)}>Keep it</button>
    <button class="btn-danger" onclick={removeEp}>Remove</button>
  </div>
</Sheet>

<Sheet open={confirmMusic !== null} title="Remove download?" onclose={() => (confirmMusic = null)}>
  <p class="s p">
    {confirmMusic ? titleOf(confirmMusic) : ""} will be deleted from this phone. Songs shared with another download stay until that is removed too.
  </p>
  <div class="btns">
    <button class="btn-secondary" onclick={() => (confirmMusic = null)}>Keep it</button>
    <button class="btn-danger" onclick={removeMusic}>Remove</button>
  </div>
</Sheet>

<Sheet open={confirmAll} title="Remove all downloads?" onclose={() => (confirmAll = false)}>
  <p class="s p">
    Every downloaded book, album and playlist is deleted from this phone, and active downloads are cancelled.
  </p>
  <div class="btns">
    <button class="btn-secondary" onclick={() => (confirmAll = false)}>Keep them</button>
    <button class="btn-danger" onclick={removeEverything}>Remove all</button>
  </div>
</Sheet>

<style>
  @media (min-width: 700px) {
    .page { max-width: var(--col); margin: 0 auto; }
  }
  .top { display: flex; align-items: center; gap: 4px; padding: 8px 8px 0; }
  .top h1 { font-family: var(--font-display); font-size: 22px; font-weight: 700; letter-spacing: -0.01em; }
  .back { width: 48px; height: 48px; display: flex; align-items: center; justify-content: center; }
  .card { margin: 12px 16px 0; background: var(--surface-2); border-radius: 8px; }
  .storage { padding: 16px; }
  .used { display: flex; justify-content: space-between; align-items: baseline; }
  .big { font-family: var(--font-display); font-size: 22px; font-weight: 700; }
  .s { font-size: 12px; color: var(--muted); }
  .track { height: 8px; border-radius: 4px; background: var(--border); margin-top: 12px; overflow: hidden; }
  .track div { height: 8px; background: var(--accent); }
  .help { margin-top: 10px; line-height: 1.5; }
  .persist { margin-top: 6px; }
  .settings { margin-top: 20px; }
  .srow { display: flex; align-items: center; gap: 12px; min-height: 64px; padding: 8px 8px 8px 16px; }
  .txt { flex: 1; display: flex; flex-direction: column; gap: 2px; }
  .t { font-size: 15px; font-weight: 600; }
  .switch { width: 56px; height: 48px; display: flex; align-items: center; justify-content: center; }
  .sw { width: 44px; height: 26px; border-radius: 13px; background: var(--border); padding: 3px; display: block; transition: background 0.15s; }
  .sw.on { background: var(--accent); }
  .knob { display: block; width: 20px; height: 20px; border-radius: 50%; background: var(--text); transition: transform 0.15s; }
  .sw.on .knob { transform: translateX(18px); background: var(--on-accent); }
  .hint { padding: 0 16px 14px; line-height: 1.5; }
  .fin { border-top: 1px solid var(--border); }
  .sel { height: 44px; max-width: 150px; border-radius: 8px; border: 1px solid var(--border); background: var(--bg); color: var(--text); padding: 0 8px; font-size: 13px; }
  .msg { margin: 16px 16px 0; }
  .sec { margin: 28px 16px 8px; }
  .head { display: flex; justify-content: space-between; align-items: baseline; }
  .tot { font-size: 12px; font-weight: 500; color: var(--muted); font-family: var(--font-body); }
  .items { list-style: none; margin: 0; padding: 0; }
  .item { display: flex; align-items: center; gap: 12px; padding: 8px 8px 8px 16px; }
  .cov { width: 52px; flex: none; }
  .body { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 5px; }
  .name { font-size: 14px; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .err { color: var(--danger-text); }
  .gone { color: var(--accent-text); }
  .tag { align-self: flex-start; font-size: 11px; font-weight: 600; color: var(--text-2); background: var(--chip); border-radius: 8px; padding: 1px 8px; }
  .acts { display: flex; align-items: center; flex: none; }
  .ib { width: 48px; height: 48px; display: flex; align-items: center; justify-content: center; color: var(--text-2); }
  .retry { height: 48px; padding: 0 14px; font-weight: 700; color: var(--accent-text); }
  .empty { margin: 32px 16px 0; font-size: 14px; color: var(--muted); line-height: 1.5; text-align: center; }
  .all { margin: 28px 16px 24px; }
  .all :global(.btn-danger) { width: 100%; }
  .p { font-size: 14px; line-height: 1.5; color: var(--text-2); margin-top: 8px; }
  .btns { display: flex; gap: 8px; margin-top: 16px; }
  .btns > :global(button) { flex: 1; }
</style>
