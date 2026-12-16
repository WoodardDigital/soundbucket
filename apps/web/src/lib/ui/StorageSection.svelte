<script lang="ts">
import type { StorageSummary } from "@soundbucket/api";
import { onMount } from "svelte";
import { api } from "$lib/api/client";
import { session } from "$lib/auth/session.svelte";
import { formatBytes } from "$lib/format";

/** "Storage" on /library: how large each reachable library is, your allowance, and (admins) the total. */
let summary = $state<StorageSummary | null>(null);
let failed = $state(false);

onMount(() => {
  if (session.offline) return;
  api
    .storageSummary()
    .then((s) => (summary = s))
    .catch(() => (failed = true));
});

/** Only libraries that use storage get a row; an empty one (say, podcasts that stream) is noise. */
const shown = $derived(summary ? summary.libraries.filter((l) => l.bytes > 0) : []);
/** Bars are proportional to the total for admins, otherwise to the largest library shown. */
const scale = $derived.by(() => {
  if (!summary) return 1;
  if (summary.totalBytes !== undefined) return Math.max(1, summary.totalBytes);
  return Math.max(1, ...shown.map((l) => l.bytes));
});
const pct = (bytes: number, of: number) => (of <= 0 ? 0 : Math.min(100, (bytes / of) * 100));
const allowance = $derived(
  summary?.allowance && summary.allowance.maxBytes > 0 ? summary.allowance : null,
);
const over = $derived(allowance !== null && allowance.usedBytes > allowance.maxBytes);
/** Unknown kinds (a future library type) fall back to the raw name rather than breaking the label. */
const KIND: Record<string, string> = {
  book: "Books",
  sermon: "Sermons",
  music: "Music",
  podcast: "Podcasts",
};
const kindLabel = (k: string) => KIND[k] ?? k;

const STORAGE_LABEL = { s3: "S3 storage", gdrive: "Google Drive" } as const;
type Where = keyof typeof STORAGE_LABEL;
/**
 * Libraries grouped by where they live. Only grouped (with headings and subtotals) when more than one
 * kind of storage is in play; a server with just a bucket keeps the plain list.
 */
const groups = $derived.by(() => {
  if (!summary) return [];
  const out: {
    where: Where;
    label: string;
    libraries: StorageSummary["libraries"];
    bytes: number;
  }[] = [];
  for (const where of ["s3", "gdrive"] as const) {
    const libs = shown.filter((l) => (l.storage ?? "s3") === where);
    const adminTotal = summary.totalsByStorage?.[where];
    if (libs.length === 0 && !adminTotal) continue;
    out.push({
      where,
      label: STORAGE_LABEL[where],
      libraries: libs,
      bytes: adminTotal ?? libs.reduce((t, l) => t + l.bytes, 0),
    });
  }
  return out;
});
const grouped = $derived(groups.length > 1);
</script>

{#if summary && (shown.length > 0 || allowance)}
  <section aria-labelledby="storage-h" class="storage" data-testid="storage-section">
    <h2 id="storage-h" class="h2">Storage</h2>
    <ul class="rows">
      {#each groups as g (g.where)}
        {#if grouped}
          <li class="group" data-testid="storage-group-{g.where}">{g.label}</li>
        {/if}
        {#each g.libraries as l (l.id)}
          <li class="row">
            <div class="line">
              <span class="name">{l.name}</span>
              <span class="size">{formatBytes(l.bytes)}</span>
            </div>
            <span
              class="bar"
              role="meter"
              aria-label="{l.name} size"
              aria-valuemin="0"
              aria-valuemax={scale}
              aria-valuenow={Math.min(l.bytes, scale)}
              aria-valuetext="{formatBytes(l.bytes)}, {kindLabel(l.kind)}"
            >
              <span class="fill" style="width: {pct(l.bytes, scale)}%"></span>
            </span>
          </li>
        {/each}
        {#if grouped}
          <li class="row subtotal">
            <div class="line">
              <span class="name">{g.label} total</span>
              <span class="size">{formatBytes(g.bytes)}</span>
            </div>
            <span
              class="bar"
              role="meter"
              aria-label="{g.label} total"
              aria-valuemin="0"
              aria-valuemax={scale}
              aria-valuenow={Math.min(g.bytes, scale)}
              aria-valuetext={formatBytes(g.bytes)}
            >
              <span class="fill" style="width: {pct(g.bytes, scale)}%"></span>
            </span>
          </li>
        {/if}
      {/each}
      {#if summary.totalBytes !== undefined}
        <li class="row total">
          <div class="line">
            <span class="name">{grouped ? "Overall total" : "Total"}</span>
            <span class="size">{formatBytes(summary.totalBytes)}</span>
          </div>
          <span
            class="bar"
            role="meter"
            aria-label="Total storage"
            aria-valuemin="0"
            aria-valuemax={scale}
            aria-valuenow={Math.min(summary.totalBytes, scale)}
            aria-valuetext={formatBytes(summary.totalBytes)}
          >
            <span class="fill" style="width: {pct(summary.totalBytes, scale)}%"></span>
          </span>
        </li>
      {/if}
      {#if allowance}
        <li class="row" class:over>
          <div class="line">
            <span class="name">Your storage</span>
            <span class="size">{formatBytes(allowance.usedBytes)} of {formatBytes(allowance.maxBytes)}</span>
          </div>
          <span
            class="bar"
            role="meter"
            aria-label="Your storage"
            aria-valuemin="0"
            aria-valuemax={allowance.maxBytes}
            aria-valuenow={Math.min(allowance.usedBytes, allowance.maxBytes)}
            aria-valuetext="{formatBytes(allowance.usedBytes)} of {formatBytes(allowance.maxBytes)}"
          >
            <span class="fill" style="width: {pct(allowance.usedBytes, allowance.maxBytes)}%"></span>
          </span>
        </li>
      {/if}
    </ul>
  </section>
{:else if failed}
  <p class="note" role="status">Couldn't load storage sizes.</p>
{/if}

<style>
  .h2 { margin: 28px 16px 6px; font-family: var(--font-display); font-size: 18px; font-weight: 700; }
  .rows { list-style: none; margin: 0; padding: 0; border-top: 1px solid var(--surface-2); }
  .row { padding: 12px 16px; border-bottom: 1px solid var(--surface-2); display: flex; flex-direction: column; gap: 8px; }
  .line { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; }
  .name { font-size: 14px; font-weight: 600; color: var(--text); min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .size { font-size: 12px; color: var(--text-2); flex: none; }
  .bar { display: block; height: 6px; border-radius: 3px; background: var(--surface-2); overflow: hidden; }
  .fill { display: block; height: 100%; background: var(--accent); }
  .total .name { color: var(--accent-text); }
  .group { padding: 14px 16px 6px; font-size: 11px; font-weight: 700; letter-spacing: 0.06em; text-transform: uppercase; color: var(--muted); border-bottom: 1px solid var(--surface-2); }
  .subtotal .name { color: var(--text-2); }
  .over .fill { background: var(--bad); }
  .over .size { color: var(--danger-text); }
  .note { margin: 16px 16px 0; font-size: 12px; color: var(--muted); }
</style>
