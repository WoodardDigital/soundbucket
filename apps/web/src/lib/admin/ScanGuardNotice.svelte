<script lang="ts">
import type { ScanRun } from "@soundbucket/api";
import { onDestroy, onMount } from "svelte";
import { ApiError, api } from "$lib/api/client";
import Sheet from "$lib/ui/Sheet.svelte";

/**
 * Shown when a library's latest scan stopped at the missing-files safety guard. Offers "Scan anyway"
 * (a full scan with `force`) behind a confirm step. Renders nothing for any other state.
 */
let {
  libraryId,
  drive = false,
  onfinished,
}: { libraryId: string; drive?: boolean; onfinished?: () => void } = $props();

let run = $state<ScanRun | null>(null);
let open = $state(false);
let busy = $state(false);
let error = $state<string | null>(null);
let notice = $state("");
let timer: ReturnType<typeof setTimeout> | null = null;
let alive = true;

const guarded = (r: ScanRun | null | undefined): r is ScanRun =>
  !!r &&
  r.status === "failed" &&
  (r.errorCode === "missing_guard" || (r.error ?? "").startsWith("refusing to mark "));

/** "refusing to mark 112 of 112 files missing" */
const counts = $derived.by(() => {
  const m = /refusing to mark (\d+) of (\d+)/.exec(run?.error ?? "");
  return m ? { n: Number(m[1]), known: Number(m[2]) } : null;
});

async function refresh(): Promise<ScanRun | null> {
  try {
    const r = await api.libraryScans(libraryId, 1);
    return r.runs[0] ?? null;
  } catch {
    return null;
  }
}

onMount(async () => {
  const latest = await refresh();
  if (alive) run = guarded(latest) ? latest : null;
});
onDestroy(() => {
  alive = false;
  if (timer) clearTimeout(timer);
});

async function follow(tries: number): Promise<void> {
  const latest = await refresh();
  if (!alive) return;
  if (latest && latest.status === "running" && tries > 0) {
    timer = setTimeout(() => void follow(tries - 1), 2500);
    return;
  }
  busy = false;
  run = guarded(latest) ? latest : null;
  notice = latest?.status === "ok" ? "Scan finished." : "";
  onfinished?.();
}

async function scanAnyway() {
  error = null;
  busy = true;
  try {
    const r = await api.forceScanLibrary(libraryId);
    open = false;
    notice = r.alreadyRunning ? "A scan is already running." : "Scanning…";
    await follow(48);
  } catch (err) {
    busy = false;
    open = false;
    error =
      err instanceof ApiError && !err.isNetwork
        ? err.message || "Couldn't start the scan."
        : "Couldn't start the scan.";
  }
}
</script>

{#if run || notice || error}
  <div class="guard">
    {#if run}
      <p class="head">This scan stopped early</p>
      <p>
        This scan stopped because {counts ? `${counts.n} of ${counts.known}` : "many"} files seem to be gone at once.
        SoundBucket stops in case {drive ? "Google Drive" : "the bucket"} gave a bad answer. If you
        {drive ? "moved or deleted" : "removed"} those files on purpose, scan anyway: they'll be removed from this
        library. Listening history is kept.
      </p>
      <button class="btn-secondary big" disabled={busy} onclick={() => { open = true; }}>Scan anyway</button>
    {/if}
    {#if notice}<p class="ok" role="status">{notice}</p>{/if}
    {#if error}<p class="err" role="alert">{error}</p>{/if}
  </div>
{/if}

<Sheet {open} title="Scan anyway?" onclose={() => { if (!busy) open = false; }}>
  <p class="sheet-text">
    SoundBucket will scan the whole library and remove the files it can't find. Listening history is kept.
  </p>
  <div class="actions">
    <button class="btn-secondary big" disabled={busy} onclick={() => { open = false; }}>Cancel</button>
    <button class="btn-primary big" disabled={busy} onclick={scanAnyway}>Scan anyway</button>
  </div>
</Sheet>

<style>
  .guard {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 8px;
    margin: 8px 0;
    padding: 12px;
    border: 1px solid var(--border);
    border-radius: 12px;
  }
  .guard p { margin: 0; }
  .head { font-weight: 600; }
  .ok { color: var(--ok, inherit); }
  .err { color: var(--danger, inherit); }
  .sheet-text { margin: 0 0 12px; }
  .actions { display: flex; gap: 8px; justify-content: flex-end; padding-bottom: 12px; }
</style>
