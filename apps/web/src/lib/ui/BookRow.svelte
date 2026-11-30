<script lang="ts">
import type { ItemSummary } from "@soundbucket/api";
import { authorsLine } from "../format";
import { downloads } from "../offline/downloads.svelte";
import { progressStore } from "../progress.svelte";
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

<a class="row" href={`/books/${item.id}`}>
  <span class="art">
    <Cover id={item.id} title={item.title} coverHash={item.coverHash} radius={6} fontSize={11} />
    {#if pct > 0 && !finished}
      <span class="bar"><ProgressBar {pct} /></span>
    {/if}
  </span>
  <span class="txt">
    <span class="t">{item.title}</span>
    <span class="s">{authorsLine(item.authors)}</span>
    <span class="s">
      {#if downloads.isDownloaded(item.id)}<DownloadBadge />{/if}{status}
    </span>
  </span>
</a>

<style>
  .row {
    display: flex;
    align-items: center;
    gap: 12px;
    padding: 8px 16px;
    min-height: 60px;
  }
  .art {
    position: relative;
    width: 56px;
    height: 56px;
    flex: none;
    display: block;
  }
  .bar {
    position: absolute;
    left: 0;
    right: 0;
    bottom: 0;
  }
  .txt {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 3px;
  }
  .t {
    font-size: 14px;
    font-weight: 600;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .s {
    font-size: 12px;
    color: var(--muted);
    display: flex;
    align-items: center;
    gap: 4px;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
</style>
