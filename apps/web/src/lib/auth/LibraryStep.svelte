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

type Kind = "book" | "sermon" | "music" | "podcast";
const TYPES = [
  { id: "book", label: "Audiobooks", enabled: true },
  { id: "sermon", label: "Sermons", enabled: true },
  { id: "music", label: "Music", enabled: true },
  { id: "podcast", label: "Podcasts", enabled: true },
];
const DEFAULT_NAMES: Record<Kind, string> = {
  book: "Audiobooks",
  sermon: "Sermons",
  music: "Music",
  podcast: "Podcasts",
};
const DEFAULT_PREFIX: Record<Kind, string> = {
  book: "audiobooks/",
  sermon: "sermons/",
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
  // Podcasts default to their own folder (streaming doesn't use the bucket). Other types point at media
  // already in the bucket, so the admin types the real folder (the placeholder shows an example).
  if (Object.values(DEFAULT_PREFIX).includes(prefix)) prefix = "";
  if (next === "podcast" && prefix === "") prefix = DEFAULT_PREFIX.podcast;
  kind = next;
}

async function submit() {
  if (busy || libName.trim().length === 0) return;
  busy = true;
  error = "";
  try {
    const r = await api.createLibrary({ name: libName.trim(), kind, prefix: prefix.trim() });
    await session.refresh();
    const done =
      kind === "podcast" ? "Library created." : "Library created. The first scan has started.";
    // The server warns (without failing) when the folder holds no files, e.g. a wrong-case name.
    const warnings = r?.warnings ?? [];
    toast.show(warnings.length ? `${done} Warning: ${warnings.join(" ")}` : done, {
      ...(warnings.length ? { ms: 12_000 } : {}),
    });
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
      <span class="label">Type (can't be changed later)</span>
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
      {:else if kind === "sermon"}
        <p class="help">Each file is its own sermon. Top folders are preachers. Folder in your bucket that holds them (case matters), e.g. {DEFAULT_PREFIX[kind]}.</p>
      {:else}
        <p class="help">Folder in your bucket that holds them (case matters), e.g. {DEFAULT_PREFIX[kind]}.</p>
      {/if}
    </div>
  </form>
</div>

<div class="bar-bottom">
  <button
    class="btn-primary"
    type="submit"
    form="library-form"
    disabled={libName.trim().length === 0 || prefix.trim().length === 0 || busy}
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
    flex-wrap: wrap;
    gap: 8px;
  }
  .type {
    flex: 1 1 40%;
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
