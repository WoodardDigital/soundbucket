<script lang="ts">
import { goto } from "$app/navigation";
import { ApiError } from "$lib/api/client";
import { session } from "$lib/auth/session.svelte";
import { type RetentionChoice, retentionValid } from "$lib/podcasts/format";
import Sheet from "$lib/ui/Sheet.svelte";
import {
  defaultYoutubeOptions,
  type YoutubeResolved,
  youtubeApi,
  youtubeErrorMessage,
  youtubeOptionsValid,
} from "./api";
import YouTubeOptions from "./YouTubeOptions.svelte";

/** Add a YouTube channel or playlist (spec 9.2): paste a link, check what it is, pick options, add. */
let {
  open,
  onclose,
  onadded,
}: { open: boolean; onclose: () => void; onadded?: (id: string) => void } = $props();

const libs = $derived(session.podcastLibraries);
let libraryId = $state("");
let input = $state("");
let resolved = $state<YoutubeResolved | null>(null);
let options = $state(defaultYoutubeOptions());
let retentionKind = $state<RetentionChoice>("all");
let retentionValue = $state(30);
let resolving = $state(false);
let busy = $state(false);
let error = $state<string | null>(null);
let existingId = $state<string | null>(null);

$effect(() => {
  if (!libraryId && libs[0]) libraryId = libs[0].id;
});

function changed() {
  resolved = null;
  error = null;
  existingId = null;
}

async function lookUp() {
  const q = input.trim();
  if (!q || resolving) return;
  resolving = true;
  changed();
  try {
    resolved = await youtubeApi.resolve(q, libraryId || undefined);
  } catch (e) {
    error =
      e instanceof ApiError
        ? youtubeErrorMessage(e, "Couldn't look that up. Check the link and try again.")
        : "Couldn't look that up. Try again.";
  } finally {
    resolving = false;
  }
}

const valid = $derived(
  !!resolved &&
    !resolved.alreadyAdded &&
    !!libraryId &&
    youtubeOptionsValid(options) &&
    retentionValid(retentionKind, retentionValue),
);

async function submit() {
  if (!resolved || busy || !valid) return;
  busy = true;
  error = null;
  existingId = null;
  try {
    const created = await youtubeApi.createPodcast({
      libraryId,
      source: { type: "youtube", kind: resolved.kind, id: resolved.id, options: { ...options } },
      storageMode: "preserve",
      retention: {
        kind: retentionKind,
        value: retentionKind === "all" ? null : Math.round(retentionValue),
      },
    });
    onadded?.(created.id);
    onclose();
    await goto(`/podcasts/${created.id}`);
  } catch (e) {
    if (e instanceof ApiError) {
      error = youtubeErrorMessage(e);
      if (e.code === "already_subscribed") existingId = e.podcastId ?? null;
    } else error = "Couldn't add that source. Try again.";
  } finally {
    busy = false;
  }
}

function onkeydown(e: KeyboardEvent) {
  if (e.key === "Enter" && e.target instanceof HTMLInputElement && e.target.id === "yt-input") {
    e.preventDefault();
    void lookUp();
  }
}
</script>

<Sheet {open} title="Add YouTube channel or playlist" {onclose}>
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div class="body" {onkeydown}>
    {#if libs.length > 1}
      <label class="lbl" for="yt-lib">Library</label>
      <select id="yt-lib" class="input" bind:value={libraryId} onchange={changed}>
        {#each libs as l (l.id)}<option value={l.id}>{l.name}</option>{/each}
      </select>
    {/if}

    <label class="lbl" for="yt-input">Channel or playlist link</label>
    <div class="row">
      <input
        id="yt-input"
        class="input"
        class:invalid={!!error}
        inputmode="url"
        autocomplete="off"
        placeholder="https://www.youtube.com/@handle"
        bind:value={input}
        oninput={changed}
      />
      <button class="look" type="button" disabled={!input.trim() || resolving} onclick={() => void lookUp()}>
        {resolving ? "Looking…" : "Look up"}
      </button>
    </div>
    {#if error}
      <p class="err" role="alert">
        {error}
        {#if existingId}<a href="/podcasts/{existingId}" class="link-accent" onclick={onclose}>Open it</a>{/if}
      </p>
    {/if}

    {#if resolved}
      <div class="found" role="status">
        {#if resolved.cover}<img class="cv" src={resolved.cover} alt="" width="44" height="44" />{/if}
        <span class="ft">
          <span class="fn">{resolved.displayName}</span>
          <span class="fk">
            {resolved.kind === "playlist" ? "Playlist" : "Channel"}{resolved.handle ? ` · ${resolved.handle}` : ""}
          </span>
        </span>
      </div>

      {#if resolved.alreadyAdded}
        <p class="err" role="status">
          <span>Already added</span>
          {#if resolved.podcastId}<a href="/podcasts/{resolved.podcastId}" class="link-accent" onclick={onclose}>Open it</a>{/if}
        </p>
      {:else}
      <YouTubeOptions bind:options />

      <div class="field">
        <label class="lbl" for="yt-ret">Keep episodes</label>
        <select id="yt-ret" class="input" bind:value={retentionKind}>
          <option value="all">Keep all</option>
          <option value="last_n">Last N episodes</option>
          <option value="days">Last N days</option>
        </select>
        {#if retentionKind !== "all"}
          <input
            class="input num"
            type="number"
            min="1"
            aria-label={retentionKind === "last_n" ? "Number of episodes" : "Number of days"}
            bind:value={retentionValue}
          />
        {/if}
      </div>

      <p class="hint">Audio is fetched ahead of time and saved to storage, so episodes are ready to play.</p>
      {/if}
    {/if}

    <button class="submit" type="button" disabled={!valid || busy} onclick={() => void submit()}>
      {busy ? "Adding…" : "Add to podcasts"}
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
  .num {
    margin-top: 8px;
  }
  .row {
    display: flex;
    gap: 8px;
  }
  .look {
    flex: none;
    min-height: 44px;
    padding: 0 16px;
    border-radius: 22px;
    background: var(--chip);
    font-size: 13px;
    font-weight: 700;
  }
  .look:disabled {
    opacity: 0.5;
  }
  .err {
    margin-top: 8px;
    font-size: 13px;
    font-weight: 600;
    color: var(--danger-text);
  }
  .found {
    display: flex;
    align-items: center;
    gap: 12px;
    margin-top: 14px;
    padding: 8px;
    border-radius: 8px;
    background: var(--surface-2);
  }
  .cv {
    width: 44px;
    height: 44px;
    border-radius: 6px;
    object-fit: cover;
  }
  .ft {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
  }
  .fn {
    font-size: 14px;
    font-weight: 600;
  }
  .fk {
    font-size: 12px;
    color: var(--muted);
  }
  .hint {
    margin: 10px 0 0;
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
  }
  .submit:disabled {
    opacity: 0.5;
  }
</style>
