<script lang="ts">
import type { ItemSummary } from "@soundbucket/api";
import { authorsLine } from "../format";
import { downloads } from "../offline/downloads.svelte";
import { progressStore } from "../progress.svelte";
import CardPlay from "./CardPlay.svelte";
import Cover from "./Cover.svelte";
import DownloadBadge from "./DownloadBadge.svelte";
import ProgressBar from "./ProgressBar.svelte";

let { item }: { item: ItemSummary } = $props();

const pct = $derived(progressStore.percent(item.id, item.progress));
const finished = $derived(
  progressStore.get(item.id)?.isFinished ?? item.progress?.isFinished ?? false,
);
const status = $derived(finished ? "Finished" : pct > 0 ? `${pct}% listened` : "Not started");
</script>

<a class="card tile-card" href={`/books/${item.id}`}>
  <span class="art">
    <Cover id={item.id} title={item.title} coverHash={item.coverHash} />
    {#if pct > 0 && !finished}
      <span class="bar"><ProgressBar {pct} /></span>
    {/if}
    <CardPlay />
  </span>
  <span class="title tile-text">{item.title}</span>
  <span class="sub tile-text">{authorsLine(item.authors)}</span>
  <span class="status tile-text">
    {#if downloads.isDownloaded(item.id)}<DownloadBadge />{/if}{status}
  </span>
</a>

<style>
  .card {
    display: flex;
    flex-direction: column;
    gap: 4px;
    min-width: 0;
    border-radius: 8px;
  }
  .art {
    position: relative;
    display: block;
    margin-bottom: 4px;
  }
  .bar {
    position: absolute;
    left: 0;
    right: 0;
    bottom: 0;
  }
  .title {
    font-size: 13px;
    font-weight: 600;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .sub,
  .status {
    font-size: 12px;
    color: var(--muted);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    display: flex;
    align-items: center;
    gap: 4px;
  }
</style>
