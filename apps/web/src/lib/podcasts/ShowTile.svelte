<script lang="ts">
import type { PodcastSummary } from "@soundbucket/api";
import CardPlay from "$lib/ui/CardPlay.svelte";
import Cover from "$lib/ui/Cover.svelte";
import { badgeLabel, badgeText } from "./format";

let {
  show,
}: { show: Pick<PodcastSummary, "id" | "title" | "coverHash" | "unplayedCount" | "feedStatus"> } =
  $props();

const badge = $derived(badgeText(show.unplayedCount));
</script>

<a class="tile tile-card" href="/podcasts/{show.id}">
  <span class="art">
    <Cover id={show.id} title={show.title} coverHash={show.coverHash} radius={6} fontSize={14} />
    <CardPlay />
    {#if badge}
      <span class="badge" role="img" aria-label={badgeLabel(show.unplayedCount)}>{badge}</span>
    {/if}
    {#if show.feedStatus === "error"}
      <span class="stale">Not updating</span>
    {/if}
  </span>
  <span class="name tile-text">{show.title}</span>
</a>

<style>
  .tile {
    display: flex;
    flex-direction: column;
    gap: 6px;
    min-width: 0;
  }
  .art {
    position: relative;
    display: block;
    width: 100%;
    aspect-ratio: 1 / 1;
  }
  .badge {
    position: absolute;
    top: 6px;
    right: 6px;
    min-width: 22px;
    height: 22px;
    padding: 0 6px;
    border-radius: 11px;
    background: var(--accent);
    color: var(--on-accent);
    font-size: 12px;
    font-weight: 700;
    display: flex;
    align-items: center;
    justify-content: center;
  }
  .stale {
    position: absolute;
    left: 6px;
    bottom: 6px;
    padding: 2px 6px;
    border-radius: 4px;
    background: rgba(0, 0, 0, 0.7);
    color: var(--danger-text);
    font-size: 10px;
    font-weight: 700;
  }
  .name {
    font-size: 12px;
    font-weight: 600;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
</style>
