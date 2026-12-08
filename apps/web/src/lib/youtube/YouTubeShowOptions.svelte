<script lang="ts">
import { ApiError } from "$lib/api/client";
import Sheet from "$lib/ui/Sheet.svelte";
import { toast } from "$lib/ui/toast.svelte";
import { type YoutubeOptions, youtubeApi, youtubeErrorMessage, youtubeOptionsValid } from "./api";
import YouTubeOptions from "./YouTubeOptions.svelte";

/** A YouTube show's options, editable by its manager (`PATCH /api/podcasts/:id/youtube`). */
let {
  open,
  onclose,
  podcastId,
  current,
  onsaved,
}: {
  open: boolean;
  onclose: () => void;
  podcastId: string;
  current: YoutubeOptions;
  onsaved?: (o: YoutubeOptions) => void;
} = $props();

// svelte-ignore state_referenced_locally
let options = $state<YoutubeOptions>({ ...current });
let busy = $state(false);
let error = $state<string | null>(null);

async function save() {
  if (busy || !youtubeOptionsValid(options)) return;
  busy = true;
  error = null;
  try {
    await youtubeApi.patchOptions(podcastId, { ...options });
    onsaved?.({ ...options });
    toast.show("Saved.");
    onclose();
  } catch (e) {
    error =
      e instanceof ApiError
        ? youtubeErrorMessage(e, "Couldn't save. Try again.")
        : "Couldn't save. Try again.";
  } finally {
    busy = false;
  }
}
</script>

<Sheet {open} title="YouTube options" {onclose}>
  <YouTubeOptions bind:options />
  {#if error}<p class="err" role="alert">{error}</p>{/if}
  <button class="submit" disabled={busy || !youtubeOptionsValid(options)} onclick={() => void save()}>
    {busy ? "Saving…" : "Save"}
  </button>
</Sheet>

<style>
  .err {
    margin: 10px 0 0;
    font-size: 13px;
    font-weight: 600;
    color: var(--danger-text);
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
  }
  .submit:disabled {
    opacity: 0.5;
  }
</style>
