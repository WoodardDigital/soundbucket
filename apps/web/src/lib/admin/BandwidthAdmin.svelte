<script lang="ts">
import type { AdminUsageResponse, UsageBySource } from "@soundbucket/api";
import { onMount } from "svelte";
import { ApiError, api } from "$lib/api/client";
import { formatBytes } from "$lib/format";
import { shownName } from "./names";

const NOTE =
  "Streams played straight from your bucket are estimated from listening time; downloads, Google Drive playback and podcast proxying are measured exactly.";

let loaded = $state(false);
let error = $state<string | null>(null);
let usage = $state<AdminUsageResponse | null>(null);

const CHART_W = 300;
const CHART_H = 100;

const cards = $derived(
  usage
    ? [
        { id: "today", label: "Today", bytes: usage.overall.today },
        { id: "7d", label: "7 days", bytes: usage.overall.last7d },
        { id: "30d", label: "30 days", bytes: usage.overall.last30d },
        { id: "all", label: "All time", bytes: usage.overall.allTime },
      ]
    : [],
);
const daily = $derived(usage?.daily ?? []);
const max = $derived(Math.max(1, ...daily.map((d) => d.bytes)));
const slot = $derived(daily.length > 0 ? CHART_W / daily.length : CHART_W);
const chartLabel = $derived(
  `Daily bandwidth for the last ${daily.length} days, highest ${formatBytes(Math.max(0, ...daily.map((d) => d.bytes)))}`,
);

const measured = (s: UsageBySource): number => s.stream_proxied + s.download + s.podcast_proxy;

function msg(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.isNetwork) return "Can't reach the server.";
    return err.message || "Couldn't load the bandwidth report.";
  }
  return "Couldn't load the bandwidth report.";
}

async function load(): Promise<void> {
  error = null;
  try {
    usage = await api.adminUsage();
  } catch (err) {
    error = msg(err);
  }
  loaded = true;
}

onMount(() => {
  void load();
});
</script>

{#if !loaded}
  <p class="empty" aria-busy="true">Loading…</p>
{:else if error}
  <div class="pad"><div class="alert" role="alert">{error}</div></div>
  <div class="pad"><button class="btn-secondary" onclick={() => load()}>Try again</button></div>
{:else if usage}
  <h2 class="h2">Bandwidth</h2>
  <p class="note">{NOTE}</p>

  <ul class="cards" aria-label="Bandwidth totals">
    {#each cards as c (c.id)}
      <li class="card">
        <span class="cl">{c.label}</span>
        <span class="cv">{formatBytes(c.bytes)}</span>
      </li>
    {/each}
  </ul>

  <h2 class="h2">Last 30 days</h2>
  <div class="chartbox">
    <svg
      class="chart"
      role="img"
      aria-label={chartLabel}
      viewBox={`0 0 ${CHART_W} ${CHART_H}`}
      preserveAspectRatio="none"
    >
      {#each daily as d, i (d.day)}
        {@const h = d.bytes > 0 ? Math.max(1.5, (d.bytes / max) * CHART_H) : 0}
        <rect
          class="bar"
          x={i * slot + slot * 0.15}
          y={CHART_H - h}
          width={slot * 0.7}
          height={h}
        ><title>{`${d.day}: ${formatBytes(d.bytes)}`}</title></rect>
      {/each}
    </svg>
    <ul class="sr-only" aria-label="Bandwidth per day">
      {#each daily as d (d.day)}
        <li>{d.day}: {formatBytes(d.bytes)}</li>
      {/each}
    </ul>
    {#if daily.length > 0}
      <div class="axis" aria-hidden="true">
        <span>{daily[0]?.day}</span><span>{daily[daily.length - 1]?.day}</span>
      </div>
    {/if}
  </div>

  <h2 class="h2">By person</h2>
  {#if usage.users.length === 0}
    <p class="note">No bandwidth recorded yet.</p>
  {:else}
    <!-- Focusable so keyboard users can scroll the wide table. -->
    <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
    <div class="scroll" role="region" aria-label="Bandwidth by person" tabindex="0">
      <table>
        <thead>
          <tr>
            <th scope="col">Person</th>
            <th scope="col" class="n">7 days</th>
            <th scope="col" class="n">30 days</th>
            <th scope="col" class="n">All time</th>
            <th scope="col" class="n">Measured (30 d)</th>
            <th scope="col" class="n">Estimated (30 d)</th>
          </tr>
        </thead>
        <tbody>
          {#each usage.users as u (u.userId)}
            <tr>
              <th scope="row">
                <span class="who">
                  <span class="gname">{shownName(u)}</span>
                  {#if u.adminLabel}<span class="meta">@{u.username}</span>{/if}
                </span>
              </th>
              <td class="n">{formatBytes(u.last7d)}</td>
              <td class="n">{formatBytes(u.last30d)}</td>
              <td class="n">{formatBytes(u.allTime)}</td>
              <td class="n">{formatBytes(measured(u.bySource))}</td>
              <td class="n">{formatBytes(u.bySource.stream_estimated)}</td>
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
  {/if}
{/if}

<style>
  .pad { padding: 8px 16px 0; }
  .empty { margin: 48px 16px; text-align: center; color: var(--muted); font-size: 14px; }
  .h2 { margin: 24px 16px 6px; font-family: var(--font-display); font-size: 18px; font-weight: 700; }
  .note { margin: 0 16px 8px; font-size: 13px; line-height: 1.5; color: var(--muted); }
  .cards { list-style: none; margin: 8px 16px 0; padding: 0; display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
  @media (min-width: 700px) {
    .cards { grid-template-columns: repeat(4, minmax(0, 1fr)); }
  }
  .card { background: var(--surface-2); border-radius: 8px; padding: 12px; display: flex; flex-direction: column; gap: 4px; }
  .cl { font-size: 12px; font-weight: 600; color: var(--muted); }
  .cv { font-size: 20px; font-weight: 700; color: var(--text); }
  .chartbox { margin: 0 16px; background: var(--surface-2); border-radius: 8px; padding: 12px 12px 8px; }
  .chart { display: block; width: 100%; height: 120px; }
  .bar { fill: var(--accent); }
  .axis { display: flex; justify-content: space-between; margin-top: 6px; font-size: 11px; color: var(--muted); }
  .scroll { margin: 0 16px; overflow-x: auto; border: 1px solid var(--border); border-radius: 8px; }
  table { width: 100%; min-width: 560px; border-collapse: collapse; font-size: 13px; }
  th, td { padding: 10px 12px; border-bottom: 1px solid var(--surface-2); text-align: left; }
  thead th { font-size: 12px; font-weight: 700; color: var(--muted); white-space: nowrap; }
  tbody th { font-weight: 400; }
  .who { display: flex; flex-direction: column; gap: 2px; }
  .n { text-align: right; white-space: nowrap; font-variant-numeric: tabular-nums; color: var(--text-2); }
  .gname { font-size: 14px; font-weight: 600; color: var(--text); }
  .meta { font-size: 12px; color: var(--muted); }
  tbody tr:last-child th, tbody tr:last-child td { border-bottom: 0; }
</style>
