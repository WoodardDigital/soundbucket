<script lang="ts">
import type { UserLibrary } from "@soundbucket/api";
import { ApiError, api } from "$lib/api/client";
import { errorMessage } from "$lib/api/messages";
import { session } from "$lib/auth/session.svelte";
import Sheet from "$lib/ui/Sheet.svelte";

/** "New library" for users: name plus Audiobooks/Sermons/Music. Shared by the Upload screen and Account. */
let {
  open,
  onclose,
  oncreated,
}: { open: boolean; onclose: () => void; oncreated: (lib: UserLibrary) => void } = $props();

let name = $state("");
let kind = $state<"book" | "sermon" | "music">("book");
let busy = $state(false);
let error = $state<string | null>(null);

$effect(() => {
  if (open) {
    name = "";
    kind = "book";
    error = null;
  }
});

async function submit(e: SubmitEvent) {
  e.preventDefault();
  const trimmed = name.trim();
  if (trimmed.length < 1 || trimmed.length > 100) {
    error = "Library name must be 1 to 100 characters.";
    return;
  }
  busy = true;
  error = null;
  try {
    const r = await api.createUserLibrary({
      name: trimmed,
      kind,
    });
    await session.refreshMe();
    oncreated(r.library);
  } catch (err) {
    error = errorMessage(err);
    if (err instanceof ApiError && err.code === "storage_read_only") {
      await session.refreshMe();
    }
  } finally {
    busy = false;
  }
}
</script>

<Sheet {open} title="New library" {onclose}>
  <form onsubmit={submit}>
    <div class="field">
      <label for="nl-name">Name</label>
      <!-- svelte-ignore a11y_autofocus -->
      <input id="nl-name" class="input" bind:value={name} maxlength="100" autocomplete="off" autofocus />
    </div>
    <div class="field">
      <span id="nl-kind" class="label">Type (can't be changed later)</span>
      <div class="seg" role="group" aria-labelledby="nl-kind">
        <button type="button" aria-pressed={kind === "book"} class:on={kind === "book"} onclick={() => (kind = "book")}>Audiobooks</button>
        <button type="button" aria-pressed={kind === "sermon"} class:on={kind === "sermon"} onclick={() => (kind = "sermon")}>Sermons</button>
        <button type="button" aria-pressed={kind === "music"} class:on={kind === "music"} onclick={() => (kind = "music")}>Music</button>
      </div>
    </div>
    {#if kind === "sermon"}
      <p class="help">Each file is its own sermon. Top folders are preachers.</p>
    {/if}
    {#if error}<p class="alert gap" role="alert">{error}</p>{/if}
    <div class="btns">
      <button type="button" class="btn-secondary" onclick={onclose}>Cancel</button>
      <button type="submit" class="btn-primary" disabled={busy}>Create</button>
    </div>
  </form>
</Sheet>

<style>
  .seg { display: grid; grid-template-columns: 1fr 1fr 1fr; gap: 4px; background: var(--surface-2); border-radius: 24px; padding: 3px; }
  .seg button { height: 44px; border-radius: 21px; font-size: 14px; font-weight: 700; color: var(--text-2); }
  .seg button.on { background: var(--accent); color: var(--on-accent); }
  .gap { margin-top: 12px; }
  .help { margin: 0; font-size: 13px; line-height: 1.45; color: var(--text-2); }
  .btns { display: flex; gap: 8px; margin-top: 16px; }
  .btns > :global(button) { flex: 1; height: 48px; }
</style>
