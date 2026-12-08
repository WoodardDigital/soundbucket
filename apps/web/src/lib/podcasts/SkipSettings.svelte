<script lang="ts">
import type { SegmentCategory, SkipMode, SkipPrefsResponse } from "@soundbucket/api";
import { onMount } from "svelte";
import { ApiError, api } from "$lib/api/client";
import { toast } from "$lib/ui/toast.svelte";
import { modeLabel, SKIP_CATEGORIES, SKIP_MODES, withChange } from "./skip-prefs";

/**
 * Per-category skip modes. With `itemId` it edits that show's override ("Use my default" clears it);
 * without, the member's global default (Account > Playback > Skipping).
 */
let { itemId = null }: { itemId?: string | null } = $props();

let prefs = $state<SkipPrefsResponse | null>(null);
let failed = $state(false);
let busy = $state(false);

async function load() {
  failed = false;
  try {
    prefs = await api.skipPrefs();
  } catch {
    failed = true;
  }
}
onMount(() => void load());

const overridden = $derived(
  prefs && itemId ? Object.keys(prefs.shows[itemId] ?? {}).length > 0 : false,
);

function current(cat: SegmentCategory): SkipMode | "default" {
  if (!prefs) return "default";
  if (itemId === null) return prefs.default[cat];
  return prefs.shows[itemId]?.[cat] ?? "default";
}

function fail(err: unknown) {
  toast.show(
    err instanceof ApiError && err.isNetwork ? "You're offline" : "Couldn't save. Try again.",
  );
}

async function pick(cat: SegmentCategory, value: SkipMode | "default") {
  if (!prefs || busy || current(cat) === value) return;
  const before = prefs;
  const mode = value === "default" ? null : value;
  prefs = withChange(prefs, itemId, cat, mode);
  busy = true;
  try {
    if (itemId === null) await api.putSkipDefault({ [cat]: mode });
    else await api.putShowSkip(itemId, { [cat]: mode });
  } catch (err) {
    prefs = before;
    fail(err);
  } finally {
    busy = false;
  }
}

async function resetAll() {
  if (!prefs || !itemId || busy) return;
  const before = prefs;
  const shows = { ...prefs.shows };
  delete shows[itemId];
  prefs = { ...prefs, shows };
  busy = true;
  try {
    await api.deleteShowSkip(itemId);
  } catch (err) {
    prefs = before;
    fail(err);
  } finally {
    busy = false;
  }
}
</script>

<div class="skip">
  {#if failed}
    <p class="note" role="alert">
      Couldn't load skip settings. <button class="link" onclick={() => void load()}>Try again</button>
    </p>
  {:else if !prefs}
    <p class="note" aria-busy="true">Loading…</p>
  {:else}
    {#each SKIP_CATEGORIES as c (c.id)}
      <div class="row" role="group" aria-label={c.label}>
        <span class="lab">
          {c.label}
          {#if itemId && current(c.id) === "default"}
            <span class="sub">Your default: {modeLabel(prefs.default[c.id])}</span>
          {/if}
        </span>
        <div class="seg">
          {#if itemId}
            <button
              class="sg"
              class:on={current(c.id) === "default"}
              aria-pressed={current(c.id) === "default"}
              onclick={() => void pick(c.id, "default")}>Use my default</button
            >
          {/if}
          {#each SKIP_MODES as m (m.id)}
            <button
              class="sg"
              class:on={current(c.id) === m.id}
              aria-pressed={current(c.id) === m.id}
              onclick={() => void pick(c.id, m.id)}>{m.label}</button
            >
          {/each}
        </div>
      </div>
    {/each}
    {#if itemId && overridden}
      <button class="link reset" onclick={() => void resetAll()}>Reset this show to my defaults</button>
    {/if}
    <p class="note">Skipping works on episodes with detected sponsor segments, such as YouTube shows.</p>
  {/if}
</div>

<style>
  .skip {
    display: flex;
    flex-direction: column;
    gap: 12px;
  }
  .row {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .lab {
    font-size: 14px;
    font-weight: 600;
    display: flex;
    flex-direction: column;
  }
  .sub {
    font-size: 12px;
    font-weight: 400;
    color: var(--muted);
  }
  .seg {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }
  .sg {
    min-height: 44px;
    padding: 0 12px;
    border-radius: 22px;
    background: var(--chip);
    font-size: 13px;
    font-weight: 600;
  }
  .sg.on {
    background: var(--accent);
    color: var(--on-accent);
  }
  .note {
    margin: 0;
    font-size: 12px;
    color: var(--muted);
  }
  .link {
    min-height: 44px;
    font-size: 13px;
    font-weight: 700;
    color: var(--accent-text);
    text-decoration: underline;
    align-self: flex-start;
  }
</style>
