<script lang="ts">
import type { EpisodeSummary } from "@soundbucket/api";
import { longpress } from "$lib/music/longpress";
import type { Selection } from "$lib/music/selection.svelte";
import Cover from "$lib/ui/Cover.svelte";
import Icon from "$lib/ui/Icon.svelte";
import { NOT_READY_LABEL, notReadyFromPreserve, youtubeNotReady } from "$lib/youtube/api";
import { effectiveProgress, playEpisode } from "./actions";
import DlToggle from "./DlToggle.svelte";
import { episodeMeta, episodeProgressPct, isInProgress, isPlayed } from "./format";

/**
 * `list`: cover, title, "Show · Today · 46 min", download toggle, round play button (Podcasts tab, Home; More only when `onmore` is passed).
 * `show`: title with a Played check, meta, a 4 px progress bar, download toggle, More (show detail).
 */
let {
  ep,
  variant = "list",
  onmore,
  sel,
  order,
  youtube = false,
}: {
  ep: EpisodeSummary;
  variant?: "list" | "show";
  onmore?: (ep: EpisodeSummary) => void;
  /** Multi-select: while `sel.active` the row is a labelled checkbox; long-press on touch enters it. */
  sel?: Selection;
  /** Row order of the list, for shift-click ranges. */
  order?: string[];
  /** The show is a YouTube source: an episode with no copy yet says so. */
  youtube?: boolean;
} = $props();
const notReady = $derived.by(() => {
  if (!youtube || ep.preserved || ep.pinned) return null;
  if (ep.preserveState !== undefined) {
    const st = notReadyFromPreserve(ep.preserveState);
    return st ? NOT_READY_LABEL[st] : null;
  }
  return NOT_READY_LABEL[youtubeNotReady.get(ep.id) ?? "not_downloaded"];
});
const selecting = $derived(sel?.active === true);

const view = $derived({ ...ep, progress: effectiveProgress(ep) });
const played = $derived(isPlayed(view));
const inProgress = $derived(isInProgress(view));
const meta = $derived(episodeMeta(view, { withShow: variant === "list" }));
</script>

{#if selecting && sel}
  <label class="srow pick" class:picked={sel.has(ep.id)}>
    <input
      type="checkbox"
      class="chk"
      checked={sel.has(ep.id)}
      aria-label="Select {ep.title}"
      onclick={(e) => {
        sel.click(order ?? [ep.id], ep.id, e.shiftKey);
        e.currentTarget.checked = sel.has(ep.id);
      }}
    />
    <span class="body">
      <span class="t" class:played><span class="tt">{ep.title}</span></span>
      <span class="m">{meta}</span>
    </span>
  </label>
{:else if variant === "list"}
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div class="row" use:longpress={() => sel && !sel.active && sel.enter(ep.id)}>
    <a class="cover" href="/podcasts/{ep.podcastId}" aria-label="Open {ep.podcastTitle}" tabindex="-1">
      <Cover id={ep.podcastId} title={ep.podcastTitle} coverHash={ep.coverHash} radius={6} fontSize={11} />
    </a>
    <span class="text">
      <span class="t" class:played>{ep.title}</span>
      <span class="m">{meta}</span>
    </span>
    <DlToggle {ep} />
    {#if onmore}
      <button class="more" aria-label="More options for {ep.title}" onclick={() => onmore(ep)}>
        <Icon name="more" size={20} />
      </button>
    {/if}
    <button class="play" aria-label="Play {ep.title}" onclick={() => void playEpisode(ep)}>
      <span class="disc"><Icon name="play" size={16} /></span>
    </button>
  </div>
{:else}
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div class="srow" use:longpress={() => sel && !sel.active && sel.enter(ep.id)}>
    <button class="body" aria-label="Play {ep.title}" onclick={() => void playEpisode(ep)}>
      <span class="t" class:played>
        {#if played}<Icon name="check" size={16} label="Played" />{/if}
        <span class="tt">{ep.title}</span>
      </span>
      <span class="m">
        {meta}
        {#if ep.mediaKind === "video"}<span class="tag">Video</span>{/if}
        {#if ep.preserved || ep.pinned}<span class="tag pin" title="Kept on the server">On server</span>{/if}
        {#if notReady}<span class="tag" data-testid="yt-not-ready">{notReady}</span>{/if}
      </span>
      {#if inProgress}
        <span class="bar"><span class="fill" style="width: {episodeProgressPct(view)}%"></span></span>
      {/if}
    </button>
    <DlToggle {ep} />
    {#if onmore}
      <button class="more" aria-label="More options for {ep.title}" onclick={() => onmore(ep)}>
        <Icon name="more" size={20} />
      </button>
    {/if}
  </div>
{/if}

<style>
  .row {
    display: flex;
    align-items: center;
    gap: 12px;
    padding: 8px 16px;
  }
  .cover {
    width: 52px;
    height: 52px;
    flex: none;
    display: block;
  }
  .text {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 3px;
  }
  .t {
    font-size: 14px;
    font-weight: 600;
    display: flex;
    align-items: center;
    gap: 6px;
  }
  .row .t {
    display: block;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .t.played {
    color: var(--played);
  }
  .m {
    font-size: 12px;
    color: var(--muted);
  }
  .row .m {
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .play {
    width: 44px;
    height: 44px;
    display: flex;
    align-items: center;
    justify-content: center;
    flex: none;
  }
  .disc {
    width: 36px;
    height: 36px;
    border-radius: 50%;
    background: var(--text);
    color: var(--bg);
    display: flex;
    align-items: center;
    justify-content: center;
    padding-left: 2px;
  }
  .srow {
    display: flex;
    align-items: center;
    gap: 0;
    padding: 8px 4px 8px 16px;
    min-height: 64px;
  }
  .body {
    flex: 1;
    min-width: 0;
    min-height: 48px;
    display: flex;
    flex-direction: column;
    justify-content: center;
    gap: 4px;
    text-align: left;
  }
  .tt {
    min-width: 0;
  }
  .tag {
    display: inline-block;
    margin-left: 6px;
    padding: 1px 6px;
    border-radius: 4px;
    background: var(--chip);
    color: var(--text-2);
    font-size: 10px;
    font-weight: 700;
    letter-spacing: 0.03em;
    text-transform: uppercase;
  }
  .tag.pin {
    color: var(--accent-text);
  }
  .bar {
    display: block;
    height: 4px;
    border-radius: 2px;
    background: var(--border);
  }
  .fill {
    display: block;
    height: 4px;
    border-radius: 2px;
    background: var(--accent);
  }
  .pick {
    cursor: pointer;
  }
  .pick.picked {
    background: var(--chip);
  }
  .chk {
    width: 24px;
    height: 24px;
    margin: 0 12px 0 0;
    flex: none;
    accent-color: var(--accent);
  }
  .more {
    width: 44px;
    height: 44px;
    flex: none;
    display: flex;
    align-items: center;
    justify-content: center;
    color: var(--muted);
  }
</style>
