<script lang="ts">
import type { AdminShareOut, ShareOut } from "@soundbucket/api";
import { formatBytes, formatClock, songCount, timeAgo } from "../format";
import Icon from "../ui/Icon.svelte";
import { seconds } from "./range";
import { expiresText, failureText, kindLabel } from "./text";

/** One link in a list (My shares, Admin Shares): what it plays, when it ends, how often it was played. */
let {
  share,
  oncopy,
  onrevoke,
  onclear,
}: {
  share: ShareOut | AdminShareOut;
  /** Not given for rows that cannot be copied (a clip that failed). */
  oncopy?: (s: ShareOut) => void;
  onrevoke: (s: ShareOut) => void;
  /** Admin lists only: delete this link's cached audio (it is cut again when played). */
  onclear?: (s: AdminShareOut) => void;
} = $props();

const person = $derived("username" in share ? share.username : null);
const cached = $derived("cacheBytes" in share ? share.cacheBytes : 0);
const plays = $derived(share.playCount === 1 ? "1 play" : `${share.playCount} plays`);
</script>

<li class="row" data-testid="share-row">
  <span class="grow">
    <span class="t">{share.title}</span>
    {#if share.kind === "playlist"}
      <span class="meta kind" data-testid="share-playlist">
        <Icon name="playlist" size={14} /> {kindLabel(share.kind)} · {songCount(share.trackCount ?? 0)}
      </span>
    {:else}
      {#if share.subtitle}<span class="meta">{share.subtitle}</span>{/if}
      <span class="meta">
        {kindLabel(share.kind)} · {formatClock(share.startMs)} to {formatClock(share.endMs)} ({seconds(share.endMs - share.startMs)})
      </span>
    {/if}
    <span class="meta">
      {#if person}Shared by {person} · {/if}Created {timeAgo(share.createdAt)} · {expiresText(share.expiresAt)} · {plays}
    </span>
    {#if cached > 0}<span class="meta" data-testid="share-cache">Cached audio: {formatBytes(cached)}</span>{/if}
    {#if share.state === "preparing"}<span class="meta">Preparing the clip. The link already works.</span>{/if}
    {#if share.state === "failed"}<span class="meta err">{failureText(share.failure)}</span>{/if}
  </span>
  <span class="btns">
    {#if oncopy && share.state !== "failed"}
      <button type="button" class="pill" aria-label="Copy link for {share.title}" onclick={() => oncopy(share)}>Copy</button>
    {/if}
    {#if onclear && cached > 0 && "cacheBytes" in share}
      <button type="button" class="pill" aria-label="Clear cached audio for {share.title}" onclick={() => onclear(share)}>Clear audio</button>
    {/if}
    <button type="button" class="pill danger" aria-label="Revoke link for {share.title}" onclick={() => onrevoke(share)}>Revoke</button>
  </span>
</li>

<style>
  .row { display: flex; align-items: center; gap: 12px; padding: 12px 8px 12px 16px; border-bottom: 1px solid var(--surface-2); }
  .grow { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 3px; }
  .t { font-size: 15px; font-weight: 600; color: var(--text); overflow-wrap: anywhere; }
  .meta { font-size: 12px; color: var(--muted); line-height: 1.5; overflow-wrap: anywhere; }
  .kind { display: inline-flex; align-items: center; gap: 4px; }
  .err { color: var(--danger-text); }
  .btns { display: flex; flex-direction: column; gap: 4px; flex: none; }
  .pill { height: 44px; min-width: 76px; padding: 0 14px; border-radius: 22px; background: var(--chip); color: var(--text); font-size: 13px; font-weight: 700; }
  .pill.danger { color: var(--danger-link); }
</style>
