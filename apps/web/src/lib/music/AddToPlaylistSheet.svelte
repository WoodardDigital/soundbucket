<script lang="ts">
import type { PlaylistSummary, TrackSummary } from "@soundbucket/api";
import { ApiError, api } from "../api/client";
import { session } from "../auth/session.svelte";
import { songCount } from "../format";
import Icon from "../ui/Icon.svelte";
import Sheet from "../ui/Sheet.svelte";
import { toast } from "../ui/toast.svelte";

export type AddTarget =
  | { kind: "track"; track: TrackSummary }
  | { kind: "album"; id: string; title: string }
  /** Several songs (up to 500), added in the order given. `label` is shown above the playlists. */
  | { kind: "tracks"; trackIds: string[]; label: string }
  /** Several albums (up to 100): album order, then track order. */
  | { kind: "albums"; albumIds: string[]; label: string };

let {
  open = $bindable(false),
  target,
  onadded,
}: {
  open?: boolean;
  target: AddTarget | null;
  /** The songs were added (or were already there): a page can leave selection mode. */
  onadded?: () => void;
} = $props();

let playlists = $state<PlaylistSummary[]>([]);
let loading = $state(false);
let loadError = $state<string | null>(null);
let creating = $state(false);
let name = $state("");
let nameError = $state<string | null>(null);
let busy = $state(false);
/** Session-only "added" marks; the server is the source of truth. */
let added = $state<Set<string>>(new Set());

const offline = $derived(session.offline);
/** Changes when the thing being added changes, so a reopened sheet starts fresh. */
const targetKey = $derived.by(() => {
  if (!target) return "";
  if (target.kind === "track") return target.track.id;
  if (target.kind === "album") return target.id;
  const ids = target.kind === "tracks" ? target.trackIds : target.albumIds;
  return ids.length === 0 ? "" : `${target.kind}:${ids.length}:${ids[0]}:${ids[ids.length - 1]}`;
});

function requestBody(t: AddTarget) {
  switch (t.kind) {
    case "track":
      return { trackIds: [t.track.id] };
    case "album":
      return { albumId: t.id };
    case "tracks":
      return { trackIds: t.trackIds };
    case "albums":
      return { albumIds: t.albumIds };
  }
}

const plural = (n: number) => `${n} ${n === 1 ? "song" : "songs"}`;

/** Bulk toast: how many went in, and how many were already there or unavailable. */
function bulkToast(name: string, added: number, skipped: number): string {
  if (added === 0) return `Already in ${name}`;
  const base = `Added ${plural(added)} to ${name}`;
  return skipped > 0 ? `${base} · ${skipped} already there` : base;
}

async function load() {
  loading = true;
  loadError = null;
  try {
    const r = await api.playlists(target?.kind === "track" ? target.track.id : undefined);
    playlists = r.playlists;
  } catch {
    loadError = "Couldn't load your playlists.";
  } finally {
    loading = false;
  }
}

$effect(() => {
  if (open && targetKey && !offline) {
    creating = false;
    name = "";
    nameError = null;
    added = new Set();
    void load();
  }
});

function isAdded(p: PlaylistSummary): boolean {
  return p.containsTrack === true || added.has(p.id);
}

function fail(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.isNetwork) return "You're offline";
    if (err.code === "playlist_full") return "That playlist is full.";
    if (err.code === "playlist_limit") return "You have reached the playlist limit.";
    if (err.code === "name_taken") return "You already have a playlist with that name.";
  }
  return "Couldn't update the playlist.";
}

async function addTo(p: PlaylistSummary) {
  if (!target || busy || isAdded(p)) return;
  busy = true;
  try {
    const r = await api.addToPlaylist(p.id, requestBody(target));
    added = new Set([...added, p.id]);
    if (target.kind === "tracks" || target.kind === "albums") {
      toast.show(bulkToast(p.name, r.added, r.skipped));
    } else if (target.kind === "album") {
      toast.show(
        r.added > 0
          ? `Added ${r.added} ${r.added === 1 ? "song" : "songs"} to ${p.name}`
          : `Already in ${p.name}`,
      );
    } else {
      toast.show(r.added > 0 ? `Added to ${p.name}` : `Already in ${p.name}`);
    }
    open = false;
    onadded?.();
  } catch (err) {
    toast.show(fail(err));
  } finally {
    busy = false;
  }
}

async function create(e: Event) {
  e.preventDefault();
  const n = name.trim();
  if (!target || busy || n.length === 0) return;
  busy = true;
  nameError = null;
  try {
    const r = await api.createPlaylist({ name: n, ...requestBody(target) });
    toast.show(
      target.kind === "tracks" || target.kind === "albums"
        ? bulkToast(n, r.trackCount, r.skipped)
        : `Added to ${n}`,
    );
    open = false;
    onadded?.();
  } catch (err) {
    if (err instanceof ApiError && err.code === "name_taken") {
      nameError = "You already have a playlist with that name.";
    } else {
      nameError = fail(err);
    }
  } finally {
    busy = false;
  }
}
</script>

<Sheet {open} title={creating ? "New playlist" : "Add to playlist"} onclose={() => (open = false)}>
  {#if offline}
    <p class="note">Playlists can be edited when you're online.</p>
  {:else if creating}
    <form onsubmit={create}>
      <label class="lbl" for="pl-name">Playlist name</label>
      <!-- svelte-ignore a11y_autofocus -->
      <input
        id="pl-name"
        class="input"
        class:invalid={!!nameError}
        type="text"
        maxlength="100"
        autofocus
        autocomplete="off"
        bind:value={name}
      />
      {#if nameError}<p class="err" role="alert">{nameError}</p>{/if}
      <div class="btns">
        <button type="button" class="btn-secondary" onclick={() => (creating = false)}>Back</button>
        <button type="submit" class="btn-primary" disabled={busy || name.trim().length === 0}>
          Create
        </button>
      </div>
    </form>
  {:else}
    {#if target && (target.kind === "tracks" || target.kind === "albums")}
      <p class="target">{target.label}</p>
    {/if}
    <ul>
      <li>
        <button class="row" onclick={() => (creating = true)}>
          <span class="tile new"><Icon name="plus" size={22} /></span>
          <span class="txt"><span class="t">New playlist</span></span>
        </button>
      </li>
      {#each playlists as p (p.id)}
        <li>
          <button class="row" disabled={isAdded(p) || busy} onclick={() => addTo(p)}>
            <span class="tile"><Icon name="playlist" size={22} /></span>
            <span class="txt">
              <span class="t">{p.name}</span>
              <span class="s">{isAdded(p) ? "Already added" : songCount(p.trackCount)}</span>
            </span>
            {#if isAdded(p)}<span class="ok"><Icon name="check" size={20} label="Added" /></span>{/if}
          </button>
        </li>
      {/each}
    </ul>
    {#if loading}<p class="note" aria-busy="true">Loading…</p>{/if}
    {#if loadError}<p class="err" role="alert">{loadError}</p>{/if}
  {/if}
</Sheet>

<style>
  ul {
    list-style: none;
    margin: 0;
    padding: 0;
  }
  .row {
    width: 100%;
    min-height: 56px;
    display: flex;
    align-items: center;
    gap: 12px;
    padding: 4px 0;
    text-align: left;
  }
  .row:disabled {
    opacity: 0.75;
  }
  .tile {
    width: 44px;
    height: 44px;
    flex: none;
    border-radius: 6px;
    background: var(--chip);
    color: var(--muted);
    display: flex;
    align-items: center;
    justify-content: center;
  }
  .tile.new {
    background: none;
    border: 2px dashed var(--dim);
    color: var(--accent-text);
  }
  .txt {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .t {
    font-size: 14px;
    font-weight: 600;
  }
  .s {
    font-size: 12px;
    color: var(--muted);
  }
  .ok {
    color: var(--ok);
  }
  .target {
    margin: 0 0 4px;
    font-size: 13px;
    color: var(--muted);
  }
  .note {
    margin: 16px 0;
    font-size: 14px;
    color: var(--muted);
  }
  .err {
    margin: 8px 0 0;
    font-size: 13px;
    color: var(--danger-text);
  }
  .lbl {
    display: block;
    margin: 8px 0 6px;
    font-size: 13px;
    color: var(--muted);
  }
  .btns {
    display: flex;
    gap: 12px;
    margin-top: 16px;
  }
  .btns > * {
    flex: 1;
  }
</style>
