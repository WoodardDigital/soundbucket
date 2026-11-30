<script lang="ts">
/**
 * "Create your first library" form, shared by the Setup wizard (step 3) and /setup/library, which an
 * admin reaches after the forced two-factor enrolment. It renders the scrolling body (with the
 * caller's `header` on top) and the bottom bar, so it must sit directly inside a `.screen` column.
 */
import type { Snippet } from "svelte";
import { goto } from "$app/navigation";
import { ApiError, api } from "$lib/api/client";
import { errorMessage } from "$lib/api/messages";
import { session } from "$lib/auth/session.svelte";
import Icon from "$lib/ui/Icon.svelte";
import { toast } from "$lib/ui/toast.svelte";

let { header, oncreated }: { header?: Snippet; oncreated: () => void | Promise<void> } = $props();

type Kind = "book" | "music" | "podcast";
const TYPES = [
  { id: "book", label: "Audiobooks", enabled: true },
  { id: "music", label: "Music", enabled: true },
  { id: "podcast", label: "Podcasts", enabled: true },
];
const DEFAULT_NAMES: Record<Kind, string> = {
  book: "Audiobooks",
  music: "Music",
  podcast: "Podcasts",
};
const DEFAULT_PREFIX: Record<Kind, string> = {
  book: "audiobooks/",
  music: "music/",
  podcast: "podcasts/",
};

let kind = $state<Kind>("book");
let libName = $state("Audiobooks");
let prefix = $state("");
let busy = $state(false);
let error = $state("");

function pick(next: Kind) {
  if (next === kind) return;
  // Keep a name the user typed; swap only the untouched default.
  if (Object.values(DEFAULT_NAMES).includes(libName)) libName = DEFAULT_NAMES[next];
  // Podcasts default to `podcasts/`; an untouched or default prefix follows the type.
  if (prefix === "" || Object.values(DEFAULT_PREFIX).includes(prefix)) {
    prefix = next === "podcast" ? "podcasts/" : "";
  }
  kind = next;
}

async function submit() {
  if (busy || libName.trim().length === 0) return;
  busy = true;
  error = "";
  try {
    await api.createLibrary({ name: libName.trim(), kind, prefix: prefix.trim() });
    await session.refresh();
    toast.show(
      kind === "podcast" ? "Library created." : "Library created. The first scan has started.",
    );
    await oncreated();
  } catch (err) {
    if (err instanceof ApiError && err.code === "mfa_setup_required") {
      // Two-factor is still pending: finish it first, the library step follows enrolment.
      await session.refresh();
      await goto("/enrol");
      return;
    }
    error = errorMessage(err, "generic");
  } finally {
    busy = false;
  }
}
</script>

<div class="scroll body">
  {@render header?.()}
  {#if error}
    <div class="alert err" role="alert"><Icon name="alert" size={18} /><span>{error}</span></div>
  {/if}

  <form id="library-form" onsubmit={(e) => (e.preventDefault(), submit())}>
    <div class="field top">
      <label for="libname">Library name</label>
      <input id="libname" class="input" type="text" placeholder="Audiobooks" bind:value={libName} />
    </div>
    <div class="field" role="radiogroup" aria-label="Library type">
      <span class="label">Type</span>
      <div class="types">
        {#each TYPES as t (t.id)}
          <button
            type="button"
            role="radio"
            class="type"
            class:sel={t.id === kind}
            aria-checked={t.id === kind}
            onclick={() => t.enabled && pick(t.id as Kind)}
            aria-disabled={!t.enabled}
            disabled={!t.enabled}
          >
            {t.label}
            {#if !t.enabled}<span class="soon">Coming soon</span>{/if}
          </button>
        {/each}
      </div>
    </div>
    <div class="field">
      <label for="prefix">Bucket prefix</label>
      <input
        id="prefix"
        class="input mono"
        type="text"
        autocapitalize="none"
        spellcheck="false"
        placeholder={DEFAULT_PREFIX[kind]}
        bind:value={prefix}
      />
      {#if kind === "podcast"}
        <p class="help">Only needed to keep episode copies on the server. Streaming doesn't use the bucket.</p>
      {:else}
        <p class="help">Folder in your bucket, e.g. {DEFAULT_PREFIX[kind]}. Leave empty for the whole bucket.</p>
      {/if}
    </div>
  </form>
</div>

<div class="bar-bottom">
  <button
    class="btn-primary"
    type="submit"
    form="library-form"
    disabled={libName.trim().length === 0 || busy}
  >
    {busy ? "Creating..." : "Create library"}
  </button>
</div>

<style>
  .body {
    flex: 1;
    padding: 24px 24px 16px;
  }
  .err {
    margin-top: 20px;
  }
  .top {
    margin-top: 28px;
  }
  .help {
    margin-top: 8px;
    font-size: 12px;
    line-height: 1.5;
    color: var(--muted);
  }
  .types {
    display: flex;
    gap: 8px;
  }
  .type {
    flex: 1;
    min-height: 48px;
    border-radius: 10px;
    font-size: 14px;
    font-weight: 600;
    border: 1px solid var(--border);
    background: transparent;
    color: var(--text-2);
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    padding: 4px;
  }
  .type.sel {
    border-color: var(--accent);
    background: var(--surface);
    color: var(--accent-text);
  }
  .type:disabled:not(.sel) {
    opacity: 0.55;
  }
  .soon {
    font-size: 10px;
    font-weight: 500;
    color: var(--muted);
  }
  .bar-bottom {
    padding: 12px 24px 24px;
    display: flex;
    gap: 12px;
    border-top: 1px solid var(--border);
  }
</style>
