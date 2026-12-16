<script lang="ts">
import type { SermonSummary } from "@soundbucket/api";
import { formatDuration } from "../format";
import { downloads } from "../offline/downloads.svelte";
import { formatPreached, sermonByline, sermonPct, sermonPlayed } from "../sermons";
import Cover from "./Cover.svelte";
import DownloadBadge from "./DownloadBadge.svelte";
import ProgressBar from "./ProgressBar.svelte";

let { item }: { item: SermonSummary } = $props();

const pct = $derived(sermonPct(item));
const played = $derived(sermonPlayed(item));
const byline = $derived(sermonByline(item));
const meta = $derived(
  [formatPreached(item.preachedOn), item.durationMs ? formatDuration(item.durationMs) : ""]
    .filter(Boolean)
    .join(" · "),
);
</script>

<a class="row" href={`/sermons/${item.id}`}>
  <span class="art">
    <Cover id={item.id} title={item.title} coverHash={item.coverHash ?? null} radius={6} fontSize={11} />
    {#if pct > 0 && !played}
      <span class="bar"><ProgressBar {pct} /></span>
    {/if}
  </span>
  <span class="txt">
    <span class="t">{item.title}</span>
    {#if byline}<span class="s">{byline}</span>{/if}
    <span class="s">
      {#if downloads.isDownloaded(item.id)}<DownloadBadge />{/if}{meta}
      {#if played}<span class="badge">Played</span>{:else if pct > 0}<span>{meta ? "· " : ""}{pct}%</span>{/if}
    </span>
  </span>
</a>

<style>
  .row { display: flex; align-items: center; gap: 12px; padding: 8px 16px; min-height: 60px; }
  .art { position: relative; width: 56px; height: 56px; flex: none; display: block; }
  .bar { position: absolute; left: 0; right: 0; bottom: 0; }
  .txt { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 3px; }
  .t { font-size: 14px; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .s { font-size: 12px; color: var(--muted); display: flex; align-items: center; gap: 4px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .badge { font-size: 11px; font-weight: 700; padding: 1px 7px; border-radius: 10px; background: var(--chip); color: var(--text-2); }
</style>
