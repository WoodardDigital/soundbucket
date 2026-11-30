<script lang="ts">
import { onMount, tick, untrack } from "svelte";
import { api, type DriveFolderEntry } from "$lib/api/client";
import { driveOrApiMessage } from "$lib/drive/messages";
import {
  type BrowseTab,
  type ConnectMode,
  type Crumb,
  canUseFolder,
  popToCrumb,
  pushCrumb,
  rootCrumb,
} from "$lib/drive/wizard";
import Icon from "$lib/ui/Icon.svelte";

let {
  connectionId,
  mode,
  onchoose,
}: {
  connectionId: string;
  mode: ConnectMode | null;
  /** The person tapped "Use this folder". */
  onchoose: (folder: Crumb) => void;
} = $props();

let tab = $state<BrowseTab>("my");
// the connection mode never changes while the browser is mounted
let crumbs = $state<Crumb[]>([
  rootCrumb(
    "my",
    untrack(() => mode),
  ),
]);
let entries = $state<DriveFolderEntry[]>([]);
let nextPageToken = $state<string | null>(null);
let sharedAvailable = $state(true);
let loading = $state(false);
let loadingMore = $state(false);
let error = $state<string | null>(null);
let loaded = $state(false);
let heading = $state<HTMLElement | null>(null);
let ticket = 0;

const current = $derived(crumbs[crumbs.length - 1] as Crumb);
const usable = $derived(canUseFolder(crumbs));
const myLabel = $derived(rootCrumb("my", mode).name);

async function load(more = false) {
  const mine = ++ticket;
  error = null;
  if (more) loadingMore = true;
  else loading = true;
  try {
    const res = await api.driveListFolders(
      connectionId,
      current.id,
      more ? (nextPageToken ?? undefined) : undefined,
    );
    if (mine !== ticket) return;
    entries = more ? [...entries, ...res.entries] : res.entries;
    nextPageToken = res.nextPageToken;
    sharedAvailable = res.sharedDrivesAvailable;
    loaded = true;
  } catch (err) {
    if (mine !== ticket) return;
    error = driveOrApiMessage(err);
    if (!more) entries = [];
    nextPageToken = null;
  } finally {
    if (mine === ticket) {
      loading = false;
      loadingMore = false;
    }
  }
}

/** Load the current level, then move focus to its heading so a screen reader hears where it is. */
async function go(next: Crumb[]) {
  crumbs = next;
  entries = [];
  nextPageToken = null;
  await load();
  await tick();
  heading?.focus();
}

function switchTab(t: BrowseTab) {
  if (t === tab) return;
  tab = t;
  void go([rootCrumb(t, mode)]);
}

function open(e: DriveFolderEntry) {
  void go(pushCrumb(crumbs, { id: e.id, name: e.name }));
}

function crumbTo(i: number) {
  if (i === crumbs.length - 1) return;
  void go(popToCrumb(crumbs, i));
}

onMount(() => {
  void load();
});
</script>

<div class="fb">
  <div class="tabs" role="group" aria-label="Where to look">
    <button type="button" class="tab" aria-pressed={tab === "my"} onclick={() => switchTab("my")}>{myLabel}</button>
    {#if sharedAvailable}
      <button type="button" class="tab" aria-pressed={tab === "shared"} onclick={() => switchTab("shared")}>Shared drives</button>
    {/if}
  </div>

  <nav aria-label="Folder path">
    <ol class="crumbs">
      {#each crumbs as c, i (i)}
        <li>
          {#if i === crumbs.length - 1}
            <span class="crumb here" aria-current="location">{c.name}</span>
          {:else}
            <button type="button" class="crumb" onclick={() => crumbTo(i)}>{c.name}</button>
          {/if}
        </li>
      {/each}
    </ol>
  </nav>

  <h3 class="lh" tabindex="-1" bind:this={heading}>{current.name}</h3>
  <p class="sr-live" aria-live="polite">{loading ? "Loading folders" : loaded ? `${entries.length} folders` : ""}</p>

  {#if error}
    <p class="err" role="alert">{error}</p>
    <button type="button" class="btn-secondary" onclick={() => load()}>Try again</button>
  {:else if loading}
    <p class="note" role="status">Loading…</p>
  {:else if entries.length === 0}
    <p class="note">
      {#if usable}
        No folders here. Use this folder if your audio files are directly inside it.
      {:else if tab === "shared"}
        There are no Shared drives to show.
      {:else}
        No folders here.
      {/if}
    </p>
  {:else}
    <ul class="list">
      {#each entries as e (e.id)}
        <li>
          <button type="button" class="row" onclick={() => open(e)}>
            <span class="rn">{e.name}</span>
            <Icon name="chevron" size={18} />
          </button>
        </li>
      {/each}
    </ul>
    {#if nextPageToken}
      <button type="button" class="btn-secondary more" disabled={loadingMore} onclick={() => load(true)}>
        {loadingMore ? "Loading…" : "Load more"}
      </button>
    {/if}
  {/if}

  <div class="use">
    <button type="button" class="btn-primary" disabled={!usable || loading} onclick={() => onchoose(current)}>Use this folder</button>
    {#if !usable}<p class="hint">Open the folder that holds your audio.</p>{/if}
  </div>
</div>

<style>
  .fb { display: flex; flex-direction: column; gap: 10px; margin-top: 12px; }
  .tabs { display: flex; gap: 8px; }
  .tab { flex: 1; min-height: 44px; padding: 0 10px; border-radius: 10px; background: var(--surface-2); color: var(--text-2); font-size: 14px; font-weight: 600; }
  .tab[aria-pressed="true"] { background: var(--accent); color: var(--on-accent); }
  .crumbs { display: flex; flex-wrap: wrap; align-items: center; gap: 2px 0; list-style: none; padding: 0; margin: 0; }
  .crumbs li { display: flex; align-items: center; min-width: 0; }
  .crumbs li + li::before { content: "›"; color: var(--muted); padding: 0 2px; }
  .crumb { min-height: 44px; padding: 0 6px; font-size: 13px; color: var(--accent-text); text-decoration: underline; overflow-wrap: anywhere; text-align: left; }
  .crumb.here { display: flex; align-items: center; color: var(--text); text-decoration: none; font-weight: 600; }
  .lh { margin: 4px 0 0; font-family: var(--font-display); font-size: 17px; font-weight: 700; overflow-wrap: anywhere; }
  .lh:focus { outline: none; }
  .lh:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
  .list { list-style: none; padding: 0; margin: 0; display: flex; flex-direction: column; gap: 6px; }
  .row { display: flex; align-items: center; justify-content: space-between; gap: 10px; width: 100%; min-height: 52px; padding: 0 14px; border-radius: 12px; background: var(--surface-2); color: var(--text); text-align: left; font-size: 15px; }
  .rn { min-width: 0; overflow-wrap: anywhere; }
  .more { width: 100%; }
  .note, .hint { font-size: 13px; line-height: 1.5; color: var(--muted); margin: 0; }
  .err { color: var(--danger); font-size: 13px; margin: 0; }
  .use { display: flex; flex-direction: column; gap: 6px; margin-top: 6px; }
  .sr-live { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); margin: 0; }
  :focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
</style>
