<script lang="ts">
import type { DiscoverResult, PodcastCreate, StorageMode } from "@soundbucket/api";
import { goto } from "$app/navigation";
import { ApiError, api } from "$lib/api/client";
import { session } from "$lib/auth/session.svelte";
import Cover from "$lib/ui/Cover.svelte";
import Icon from "$lib/ui/Icon.svelte";
import Sheet from "$lib/ui/Sheet.svelte";
import { addErrorMessage, podcastStorageFor, type RetentionChoice, retentionValid } from "./format";
import StorageControls from "./StorageControls.svelte";

let {
  open,
  onclose,
  capabilities,
  onadded,
}: {
  open: boolean;
  onclose: () => void;
  capabilities: {
    enabled: boolean;
    preserve: boolean;
    discovery: boolean;
    preserveReason?: "read_only" | "no_allowance" | "full" | null;
    storage?: { usedBytes: number; maxBytes: number } | null;
  };
  onadded?: (id: string) => void;
} = $props();

// Anyone with a podcast library may add a feed to it.
const libs = $derived(session.podcastLibraries);
const storage = $derived(
  podcastStorageFor(
    libs.find((l) => l.id === libraryId),
    capabilities,
  ),
);
let libraryId = $state("");
let url = $state("");
let query = $state("");
let results = $state<DiscoverResult[]>([]);
let searching = $state(false);
let searchError = $state<string | null>(null);
let picked = $state<DiscoverResult | null>(null);
let mode = $state<StorageMode>("stream");
let retentionKind = $state<RetentionChoice>("all");
let retentionValue = $state(30);
let keepVideo = $state(false);
let backfill = $state(0);
let busy = $state(false);
let error = $state<string | null>(null);
let existingId = $state<string | null>(null);

$effect(() => {
  if (!libraryId && libs[0]) libraryId = libs[0].id;
});

// Typed search: 400 ms debounce, at least 2 characters, never loads a remote image.
let timer: ReturnType<typeof setTimeout> | null = null;
let ctrl: AbortController | null = null;
function onSearchInput() {
  if (timer) clearTimeout(timer);
  ctrl?.abort();
  searchError = null;
  const q = query.trim();
  if (q.length < 2) {
    results = [];
    searching = false;
    return;
  }
  searching = true;
  timer = setTimeout(async () => {
    ctrl = new AbortController();
    try {
      results = (await api.discoverPodcasts(q, 15, ctrl.signal)).results;
    } catch (e) {
      if (e instanceof DOMException && e.name === "AbortError") return;
      results = [];
      searchError =
        e instanceof ApiError && e.isNetwork
          ? "You're offline"
          : e instanceof ApiError && e.code === "rate_limited"
            ? "Too many tries. Wait a moment."
            : "Search is unavailable right now.";
    } finally {
      searching = false;
    }
  }, 400);
}

function pick(r: DiscoverResult) {
  picked = r;
  url = r.feedUrl;
  error = null;
}

const valid = $derived(
  url.trim().length > 0 &&
    !!libraryId &&
    (mode === "stream" || retentionValid(retentionKind, retentionValue)),
);

async function submit() {
  if (busy || !valid) return;
  busy = true;
  error = null;
  existingId = null;
  const body: PodcastCreate = { libraryId, feedUrl: url.trim() };
  if (capabilities.preserve && mode === "preserve") {
    body.storageMode = "preserve";
    body.retention = {
      kind: retentionKind,
      value: retentionKind === "all" ? null : Math.round(retentionValue),
    };
    body.keepVideo = keepVideo;
    if (backfill > 0) body.backfill = Math.round(backfill);
  }
  try {
    const created = await api.createPodcast(body);
    onadded?.(created.id);
    onclose();
    await goto(`/podcasts/${created.id}`);
  } catch (e) {
    if (e instanceof ApiError) {
      error = addErrorMessage(e);
      if (e.code === "already_subscribed") existingId = e.podcastId ?? null;
    } else error = "Couldn't add that podcast. Try again.";
  } finally {
    busy = false;
  }
}

function onkeydown(e: KeyboardEvent) {
  if (e.key === "Enter" && e.target instanceof HTMLInputElement && e.target.type === "url") {
    e.preventDefault();
    void submit();
  }
}
</script>

<Sheet {open} title="Add podcast" {onclose}>
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div class="body" {onkeydown}>
    {#if libs.length > 1}
      <label class="lbl" for="pod-lib">Library</label>
      <select id="pod-lib" class="input" bind:value={libraryId}>
        {#each libs as l (l.id)}<option value={l.id}>{l.name}</option>{/each}
      </select>
    {/if}

    <label class="lbl" for="rss-url">RSS feed URL</label>
    <input
      id="rss-url"
      class="input"
      class:invalid={!!error}
      type="url"
      inputmode="url"
      autocomplete="off"
      placeholder="https://example.com/feed.xml"
      bind:value={url}
      oninput={() => (picked = null)}
    />
    {#if error}
      <p class="err" role="alert">
        {error}
        {#if existingId}<a href="/podcasts/{existingId}" class="link-accent" onclick={onclose}>Open it</a>{/if}
      </p>
    {/if}

    {#if capabilities.discovery}
      <p class="or">or</p>
      <label class="lbl" for="pod-search">Search for a show</label>
      <div class="search">
        <Icon name="search" size={18} />
        <input id="pod-search" type="search" placeholder="Show name or topic" bind:value={query} oninput={onSearchInput} />
      </div>
      {#if searching}<p class="hint" role="status">Searching…</p>{/if}
      {#if searchError}<p class="err" role="alert">{searchError}</p>{/if}
      {#if results.length > 0}
        <ul class="results" aria-label="Search results">
          {#each results as r (r.feedUrl)}
            <li>
              <button type="button" class="res" class:on={picked?.feedUrl === r.feedUrl} onclick={() => pick(r)}>
                <span class="tile"><Cover id={r.itunesId ?? r.feedUrl} title={r.title} coverHash={null} radius={6} fontSize={10} /></span>
                <span class="rt">
                  <span class="rn">{r.title}</span>
                  <span class="ra">{r.author ?? ""}{r.episodeCount ? ` · ${r.episodeCount} episodes` : ""}</span>
                </span>
              </button>
            </li>
          {/each}
        </ul>
      {/if}
    {/if}

    <StorageControls
      bind:mode
      bind:retentionKind
      bind:retentionValue
      bind:keepVideo
      bind:backfill
      preserveAllowed={storage.allowed}
      preserveBlocked={storage.blocked}
      where={storage.where}
    />

    <button class="submit" type="button" disabled={!valid || busy} onclick={() => void submit()}>
      {#if busy}<span class="spin" aria-hidden="true"></span>Adding…{:else}Add podcast{/if}
    </button>
  </div>
</Sheet>

<style>
  .body {
    padding-bottom: 8px;
  }
  .lbl {
    display: block;
    margin: 8px 0 6px;
    font-size: 12px;
    font-weight: 600;
    color: var(--text-2);
  }
  .input {
    height: 44px;
    background: var(--bg);
    border-color: var(--border-strong);
    font-size: 14px;
  }
  .or {
    margin: 12px 0 0;
    text-align: center;
    font-size: 12px;
    color: var(--muted);
  }
  .search {
    height: 44px;
    border-radius: 8px;
    background: var(--bg);
    border: 1px solid var(--border-strong);
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 0 12px;
    color: var(--muted);
  }
  .search input {
    flex: 1;
    min-width: 0;
    height: 40px;
    background: none;
    border: 0;
    color: var(--text);
    font-size: 14px;
  }
  .hint {
    margin-top: 8px;
    font-size: 12px;
    color: var(--muted);
  }
  .err {
    margin-top: 8px;
    font-size: 13px;
    font-weight: 600;
    color: var(--danger-text);
  }
  .results {
    list-style: none;
    margin: 8px 0 0;
    padding: 0;
    max-height: 240px;
    overflow-y: auto;
  }
  .res {
    width: 100%;
    min-height: 56px;
    display: flex;
    align-items: center;
    gap: 12px;
    padding: 6px 8px;
    border-radius: 8px;
    text-align: left;
    border: 2px solid transparent;
  }
  .res.on {
    border-color: var(--accent);
  }
  .tile {
    width: 44px;
    height: 44px;
    flex: none;
    display: block;
  }
  .rt {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
  }
  .rn {
    font-size: 14px;
    font-weight: 600;
  }
  .ra {
    font-size: 12px;
    color: var(--muted);
  }
  .submit {
    margin-top: 18px;
    width: 100%;
    height: 48px;
    border-radius: 24px;
    background: var(--accent);
    color: var(--on-accent);
    font-size: 14px;
    font-weight: 700;
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 8px;
  }
  .submit:disabled {
    opacity: 0.5;
  }
  .spin {
    width: 16px;
    height: 16px;
    border-radius: 50%;
    border: 2px solid rgba(0, 0, 0, 0.25);
    border-top-color: var(--on-accent);
    animation: spin 0.9s linear infinite;
  }
  @keyframes spin {
    to {
      transform: rotate(360deg);
    }
  }
</style>
