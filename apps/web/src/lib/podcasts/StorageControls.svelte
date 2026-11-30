<script lang="ts">
import type { StorageMode } from "@soundbucket/api";
import { READ_ONLY_TEXT, RETENTION_LIMITS, type RetentionChoice, retentionValid } from "./format";

/** Episodes radiogroup (Stream / Preserve) plus retention, keep-video and backfill. Shared by Add and Change. */
let {
  mode = $bindable("stream"),
  retentionKind = $bindable("all"),
  retentionValue = $bindable(30),
  keepVideo = $bindable(false),
  backfill = $bindable(0),
  preserveAllowed,
  preserveBlocked = null,
  backfillMax = 200,
  where = "server",
}: {
  mode: StorageMode;
  retentionKind: RetentionChoice;
  retentionValue: number;
  keepVideo: boolean;
  backfill: number;
  /** `capabilities.preserve`: false when the server's bucket is read-only. */
  preserveAllowed: boolean;
  /** Why saving is unavailable ("Storage is read-only", "No storage allowance", ...). */
  preserveBlocked?: string | null;
  backfillMax?: number;
  /** Where copies go: the server, or the library's Google Drive folder. */
  where?: "server" | "drive";
} = $props();

const modes = $derived<{ id: StorageMode; label: string; help: string }[]>([
  {
    id: "stream",
    label: "Stream (default)",
    help:
      where === "drive"
        ? "Keeps nothing in your Google Drive and plays from the publisher."
        : "Keeps nothing in the bucket and plays from the publisher.",
  },
  where === "drive"
    ? {
        id: "preserve",
        label: "Save episodes to your Google Drive",
        help: "Copies episodes you keep into this library's folder in your Google Drive, so they survive the feed removing them.",
      }
    : {
        id: "preserve",
        label: "Save episodes to storage",
        help: "Copies episodes into the server's storage so they survive the feed removing them.",
      },
]);
const kinds: { id: RetentionChoice; label: string }[] = [
  { id: "all", label: "Keep all" },
  { id: "last_n", label: "Last N episodes" },
  { id: "days", label: "Last N days" },
];
const limit = $derived(retentionKind === "all" ? null : RETENTION_LIMITS[retentionKind]);
const valueOk = $derived(retentionValid(retentionKind, retentionValue));
</script>

<div role="radiogroup" aria-label="How episodes are kept" class="grp">
  <p class="lbl">Episodes</p>
  {#each modes as m (m.id)}
    {@const disabled = m.id === "preserve" && !preserveAllowed}
    <button
      type="button"
      role="radio"
      class="opt"
      class:on={mode === m.id}
      aria-checked={mode === m.id}
      aria-disabled={disabled}
      {disabled}
      onclick={() => (mode = m.id)}
    >
      <span class="dot" class:on={mode === m.id}></span>
      <span class="txt">
        <span class="l">{m.label}</span>
        <span class="h">{m.id === "preserve" && disabled ? (preserveBlocked ?? READ_ONLY_TEXT) : m.help}</span>
      </span>
    </button>
  {/each}
</div>

{#if mode === "preserve" && preserveAllowed}
  <div class="more">
    <div role="radiogroup" aria-label="Retention" class="kinds">
      {#each kinds as k (k.id)}
        <button
          type="button"
          role="radio"
          class="k"
          class:on={retentionKind === k.id}
          aria-checked={retentionKind === k.id}
          onclick={() => (retentionKind = k.id)}>{k.label}</button
        >
      {/each}
    </div>
    {#if limit}
      <label class="num">
        <span class="lbl">{retentionKind === "last_n" ? "Episodes to keep" : "Days to keep"}</span>
        <input
          class="input"
          type="number"
          inputmode="numeric"
          min={limit.min}
          max={limit.max}
          bind:value={retentionValue}
          aria-invalid={!valueOk}
        />
      </label>
      {#if !valueOk}<p class="bad" role="alert">Enter a number from {limit.min} to {limit.max}.</p>{/if}
    {/if}
    <label class="chk">
      <input type="checkbox" bind:checked={keepVideo} />
      <span class="txt"><span class="l">Keep video</span><span class="h">Larger files. Off keeps audio only.</span></span>
    </label>
    <label class="num">
      <span class="lbl">Also keep the latest N existing episodes</span>
      <input class="input" type="number" inputmode="numeric" min="0" max={backfillMax} bind:value={backfill} />
    </label>
  </div>
{/if}

<style>
  .grp {
    margin-top: 18px;
  }
  .lbl {
    display: block;
    margin: 0 0 6px;
    font-size: 12px;
    font-weight: 600;
    color: var(--text-2);
  }
  .opt {
    width: 100%;
    min-height: 64px;
    margin-bottom: 8px;
    padding: 10px 12px;
    border-radius: 8px;
    display: flex;
    align-items: flex-start;
    gap: 12px;
    background: var(--bg);
    border: 2px solid var(--border-strong);
    text-align: left;
  }
  .opt.on {
    border-color: var(--accent);
  }
  .opt:disabled {
    opacity: 0.6;
  }
  .dot {
    width: 18px;
    height: 18px;
    flex: none;
    margin-top: 2px;
    border-radius: 50%;
    border: 2px solid var(--radio-ring);
  }
  .dot.on {
    border-color: var(--accent);
    background: var(--accent);
  }
  .txt {
    flex: 1;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .l {
    font-size: 14px;
    font-weight: 700;
  }
  .h {
    font-size: 12px;
    line-height: 1.4;
    color: var(--help-text);
  }
  .more {
    margin-top: 6px;
    display: flex;
    flex-direction: column;
    gap: 12px;
  }
  .kinds {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 6px;
  }
  .k {
    min-height: 44px;
    border-radius: 8px;
    background: var(--chip);
    color: var(--text-2);
    font-size: 12px;
    font-weight: 600;
    padding: 0 6px;
  }
  .k.on {
    background: var(--accent);
    color: var(--on-accent);
  }
  .num {
    display: block;
  }
  .num .input {
    height: 44px;
  }
  .chk {
    display: flex;
    gap: 12px;
    align-items: flex-start;
    min-height: 44px;
  }
  .chk input {
    width: 22px;
    height: 22px;
    margin-top: 2px;
    accent-color: var(--accent);
  }
  .bad {
    font-size: 12px;
    color: var(--danger-text);
  }
</style>
