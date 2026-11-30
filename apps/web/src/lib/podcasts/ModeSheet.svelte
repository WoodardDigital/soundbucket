<script lang="ts">
import type { PodcastDetail, PodcastPatch, StorageMode } from "@soundbucket/api";
import { ApiError, api } from "$lib/api/client";
import Sheet from "$lib/ui/Sheet.svelte";
import { addErrorMessage, type RetentionChoice, retentionValid } from "./format";
import StorageControls from "./StorageControls.svelte";

let {
  open,
  onclose,
  show,
  preserveAllowed,
  preserveBlocked = null,
  where = "server",
  onsaved,
}: {
  open: boolean;
  onclose: () => void;
  show: PodcastDetail;
  preserveAllowed: boolean;
  preserveBlocked?: string | null;
  where?: "server" | "drive";
  onsaved: (d: PodcastDetail) => void;
} = $props();

let mode = $state<StorageMode>("stream");
let retentionKind = $state<RetentionChoice>("all");
let retentionValue = $state(30);
let keepVideo = $state(false);
let backfill = $state(0);
let busy = $state(false);
let error = $state<string | null>(null);

// Start from the show's current settings each time the sheet opens.
$effect(() => {
  if (!open) return;
  mode = show.storageMode;
  retentionKind = show.retention.kind;
  retentionValue = show.retention.value ?? 30;
  keepVideo = show.keepVideo;
  backfill = 0;
  error = null;
});

const valid = $derived(mode === "stream" || retentionValid(retentionKind, retentionValue));

async function save() {
  if (busy || !valid) return;
  busy = true;
  error = null;
  const body: PodcastPatch = { storageMode: mode };
  if (mode === "preserve") {
    body.retention = {
      kind: retentionKind,
      value: retentionKind === "all" ? null : Math.round(retentionValue),
    };
    body.keepVideo = keepVideo;
    if (backfill > 0) body.backfill = Math.round(backfill);
  }
  try {
    onsaved(await api.patchPodcast(show.id, body));
    onclose();
  } catch (e) {
    error = e instanceof ApiError ? addErrorMessage(e) : "Couldn't save. Try again.";
  } finally {
    busy = false;
  }
}
</script>

<Sheet {open} title="Episodes" {onclose}>
  <StorageControls
    bind:mode
    bind:retentionKind
    bind:retentionValue
    bind:keepVideo
    bind:backfill
    {preserveAllowed}
    {preserveBlocked}
    {where}
  />
  {#if mode === "stream" && show.storageMode === "preserve" && show.preservedCount > 0}
    <p class="note">Switching to Stream keeps the {show.preservedCount} copies already in {where === "drive" ? "your Google Drive" : "the server"}.</p>
  {/if}
  {#if error}<p class="err" role="alert">{error}</p>{/if}
  <button class="save" type="button" disabled={!valid || busy} onclick={() => void save()}>
    {busy ? "Saving…" : "Save"}
  </button>
</Sheet>

<style>
  .note {
    margin-top: 10px;
    font-size: 12px;
    color: var(--muted);
  }
  .err {
    margin-top: 10px;
    font-size: 13px;
    font-weight: 600;
    color: var(--danger-text);
  }
  .save {
    margin-top: 18px;
    width: 100%;
    height: 48px;
    border-radius: 24px;
    background: var(--accent);
    color: var(--on-accent);
    font-size: 14px;
    font-weight: 700;
  }
  .save:disabled {
    opacity: 0.5;
  }
</style>
