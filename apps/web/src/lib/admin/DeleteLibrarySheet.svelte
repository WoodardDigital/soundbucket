<script lang="ts">
import { onDestroy, onMount } from "svelte";
import {
  ApiError,
  api,
  type LibraryPurgeProgress,
  type LibraryRemoval,
  type PurgeBlock,
} from "$lib/api/client";
import Sheet from "$lib/ui/Sheet.svelte";
import { compactBytes } from "$lib/upload/format";

/**
 * The delete prompt for a library. Two choices: remove it from SoundBucket (database rows only, the
 * files stay in storage) or delete the files too (purge, only when storage is writable). Both need
 * the library's name typed; a purge also needs the "I understand" tick and shows what will go.
 * `admin` picks the server-admin delete route; owners use the owner route.
 */
let {
  library,
  admin = true,
  onclose,
  ondone,
}: {
  library: { id: string; name: string; owner?: { id: string; username: string } | null };
  admin?: boolean;
  onclose: () => void;
  ondone: (warnings: string[]) => void;
} = $props();

const POLL_MS = 1000;
const BLOCK_TEXT: Record<PurgeBlock, string> = {
  read_only: "Storage is read-only",
  not_writable: "This library's location isn't writable",
  overlap: "This library's location isn't writable: another library shares it",
};

let info = $state<LibraryRemoval | null>(null);
let infoFailed = $state(false);
let mode = $state<"remove" | "purge">("remove");
let name = $state("");
let understand = $state(false);
let busy = $state(false);
let error = $state<string | null>(null);
let progress = $state<LibraryPurgeProgress | null>(null);
let alive = true;

const nameOk = $derived(name.trim() === library.name);
const uploadsActive = $derived((info?.purge.uploadsActive ?? 0) > 0);
const canPurge = $derived((info?.purge.available ?? false) && !uploadsActive);
const blockedText = $derived.by(() => {
  if (infoFailed) return "Couldn't check whether storage is writable";
  if (info === null) return "Checking storage…";
  if (!info.purge.available) return BLOCK_TEXT[info.purge.reason ?? "not_writable"];
  if (uploadsActive) return "Finish or cancel the uploads into this library first";
  return null;
});
const retrying = $derived(info?.state?.state === "purge_failed");
const ready = $derived(
  nameOk &&
    !busy &&
    !(progress && progress.state === "running") &&
    (mode === "remove" || (canPurge && understand)),
);

function msg(err: unknown, fallback: string): string {
  if (err instanceof ApiError)
    return err.isNetwork ? "Can't reach the server." : err.message || fallback;
  return fallback;
}

onMount(async () => {
  try {
    info = await api.libraryRemoval(library.id);
  } catch {
    infoFailed = true;
  }
});
onDestroy(() => {
  alive = false;
});

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function follow(jobId: string): Promise<void> {
  while (alive) {
    const r = await api.libraryPurgeJob(jobId);
    progress = r.purge;
    if (r.purge.state === "done") {
      ondone([]);
      return;
    }
    if (r.purge.state === "purge_failed") return;
    await wait(POLL_MS);
  }
}

async function confirm(): Promise<void> {
  if (!ready) return;
  busy = true;
  error = null;
  try {
    if (mode === "remove") {
      const r = admin
        ? await api.adminDeleteLibrary(library.id)
        : await api.deleteLibrary(library.id);
      ondone(r.warnings ?? []);
      return;
    }
    const r = await api.purgeLibrary(library.id);
    progress = r.purge;
    await follow(r.purge.jobId);
  } catch (err) {
    error = msg(err, "Couldn't delete the library.");
  } finally {
    busy = false;
  }
}
</script>

<Sheet open={true} title="Delete this library?" {onclose}>
  {#if progress}
    <div class="prog" role="status" aria-live="polite">
      {#if progress.state === "running"}
        <p class="note0">Deleting files: {progress.deleted.objects} of {progress.total.objects} ({compactBytes(progress.deleted.bytes)} of {compactBytes(progress.total.bytes)})</p>
        <progress max={Math.max(1, progress.total.objects)} value={progress.deleted.objects}></progress>
      {:else if progress.state === "purge_failed"}
        <p class="err">Some files couldn't be deleted. {progress.remaining.objects} {progress.remaining.objects === 1 ? "file" : "files"} ({compactBytes(progress.remaining.bytes)}) {progress.remaining.objects === 1 ? "is" : "are"} still in storage, so the library was kept. You can retry.</p>
      {:else}
        <p class="note0">Deleted {progress.deleted.objects} files.</p>
      {/if}
    </div>
  {:else}
    <fieldset class="choices">
      <legend class="sr">What should happen to the library</legend>
      <label class="choice">
        <input type="radio" name="del-mode" value="remove" bind:group={mode} />
        <span>
          <strong>Remove from SoundBucket</strong>
          <span class="sub">
            {#if library.owner}
              {library.name} is removed from SoundBucket. Its files stay in the bucket and still count against {library.owner.username}.
            {:else}
              Removes the library from SoundBucket. Files in storage are not deleted.
            {/if}
          </span>
        </span>
      </label>
      <label class="choice" class:off={!canPurge}>
        <input type="radio" name="del-mode" value="purge" bind:group={mode} disabled={!canPurge} />
        <span>
          <strong>Delete files too</strong>
          <span class="sub">
            {#if blockedText}
              {blockedText}
            {:else if info}
              Permanently deletes {info.purge.objects} {info.purge.objects === 1 ? "file" : "files"} ({compactBytes(info.purge.bytes)}) SoundBucket knows about in this library, then removes it.
            {/if}
          </span>
        </span>
      </label>
    </fieldset>

    {#if retrying && info?.state}
      <p class="warn">An earlier attempt didn't finish: {info.state.remaining.objects} {info.state.remaining.objects === 1 ? "file is" : "files are"} still in storage ({compactBytes(info.state.remaining.bytes)}).</p>
    {/if}

    <div class="confirm">
      <label for="del-name">Type <strong>{library.name}</strong> to confirm</label>
      <input id="del-name" class="input" autocomplete="off" bind:value={name} />
    </div>
    {#if mode === "purge"}
      <label class="tick">
        <input type="checkbox" bind:checked={understand} />
        <span>I understand the files will be permanently deleted from storage</span>
      </label>
    {/if}
  {/if}

  {#if error}<p class="err" role="alert">{error}</p>{/if}

  <div class="sheetbtns">
    <button class="pill" onclick={onclose}>{progress ? "Close" : "Cancel"}</button>
    {#if progress?.state === "purge_failed"}
      <button class="pill danger" disabled={busy} onclick={() => { progress = null; mode = "purge"; understand = true; void confirm(); }}>Retry deleting files</button>
    {:else if !progress}
      <button class="pill danger" disabled={!ready} onclick={confirm}>
        {mode === "purge" ? (retrying ? "Retry deleting files" : "Delete library and files") : "Delete library"}
      </button>
    {/if}
  </div>
</Sheet>

<style>
  .choices { border: 0; padding: 0; margin: 8px 0 0; display: flex; flex-direction: column; gap: 8px; }
  .sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); }
  .choice { display: flex; gap: 10px; align-items: flex-start; padding: 10px 12px; border-radius: 8px; background: var(--surface-2, rgba(255,255,255,0.04)); font-size: 14px; }
  .choice.off { opacity: 0.6; }
  .sub { display: block; font-size: 13px; color: var(--text-2); margin-top: 2px; }
  .confirm { display: flex; flex-direction: column; gap: 6px; margin-top: 14px; }
  .confirm label { font-size: 13px; color: var(--text-2); }
  .tick { display: flex; gap: 8px; align-items: flex-start; margin-top: 12px; font-size: 13px; }
  .warn { margin: 12px 0 0; font-size: 13px; color: var(--accent-text); }
  .err { margin: 12px 0 0; font-size: 13px; color: var(--danger-strong); }
  .note0 { margin: 8px 0 0; font-size: 13px; }
  .prog progress { width: 100%; margin-top: 8px; }
  .pill:disabled { opacity: 0.4; }
  .sheetbtns { display: flex; gap: 8px; margin-top: 16px; }
  .sheetbtns > button { flex: 1; }
</style>
