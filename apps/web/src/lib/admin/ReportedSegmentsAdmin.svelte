<script lang="ts">
import type { ReportedSegment } from "@soundbucket/api";
import { onMount } from "svelte";
import { ApiError, api } from "$lib/api/client";
import { formatClock } from "$lib/format";
import { CATEGORY_LABEL } from "$lib/player/skip";
import { toast } from "$lib/ui/toast.svelte";

/** Admin > Reported segments (spec 8): suppressed segments and any with a report; restore or delete. */
let items = $state<ReportedSegment[]>([]);
let loaded = $state(false);
let error = $state<string | null>(null);
let busy = $state<string | null>(null);

async function load() {
  error = null;
  try {
    items = (await api.adminReportedSegments()).segments;
  } catch (e) {
    error = e instanceof ApiError && e.status === 404 ? null : "Couldn't load reported segments.";
  }
  loaded = true;
}
onMount(() => void load());

async function act(seg: ReportedSegment, kind: "restore" | "delete") {
  if (busy) return;
  busy = seg.id;
  try {
    if (kind === "restore") await api.adminRestoreSegment(seg.id);
    else await api.adminDeleteSegment(seg.id);
    items = items.filter((x) => x.id !== seg.id);
    toast.show(kind === "restore" ? "Segment restored." : "Segment deleted.");
  } catch (e) {
    toast.show(
      e instanceof ApiError && e.isNetwork
        ? "Can't reach the server."
        : "That didn't work. Try again.",
    );
  } finally {
    busy = null;
  }
}

const REASONS: Record<string, string> = {
  wrong_place: "wrong place",
  not_an_ad: "not an ad",
  too_long: "too long",
  too_short: "too short",
  other: "other",
};
const reasonText = (s: ReportedSegment) =>
  Object.entries(s.reasons)
    .map(([k, n]) => `${REASONS[k] ?? k} ${n}`)
    .join(", ");
</script>

<section class="card" aria-labelledby="rep-h">
  <h2 id="rep-h" class="h2">Reported segments</h2>
  {#if error}
    <p class="err" role="alert">{error}</p>
  {:else if !loaded}
    <p class="note" aria-busy="true">Loading…</p>
  {:else if items.length === 0}
    <p class="note">No reported segments.</p>
  {:else}
    <ul class="list">
      {#each items as s (s.id)}
        <li class="row">
          <span class="title">{s.episodeTitle ?? "Episode"}</span>
          <span class="meta">
            {s.showTitle ?? ""} · {CATEGORY_LABEL[s.category]} {formatClock(s.startMs)} to {formatClock(s.endMs)}
          </span>
          <span class="meta">
            {s.status === "suppressed" ? "Hidden for everyone" : "Still active"} · {s.reports}
            {s.reports === 1 ? "report" : "reports"}{reasonText(s) ? ` (${reasonText(s)})` : ""}
          </span>
          <div class="acts">
            {#if s.status === "suppressed"}
              <button class="pill" disabled={busy === s.id} onclick={() => void act(s, "restore")}>Restore</button>
            {/if}
            <button class="pill danger" disabled={busy === s.id} onclick={() => void act(s, "delete")}>Delete</button>
          </div>
        </li>
      {/each}
    </ul>
  {/if}
</section>

<style>
  .card {
    margin: 8px 16px;
    padding: 12px 14px;
    background: var(--surface-2);
    border-radius: 8px;
  }
  .h2 {
    font-family: var(--font-display);
    font-size: 18px;
    font-weight: 700;
    margin: 0 0 8px;
  }
  .note,
  .err {
    margin: 0;
    font-size: 13px;
    color: var(--muted);
  }
  .err {
    color: var(--danger-text);
  }
  .list {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 14px;
  }
  .row {
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .title {
    font-size: 14px;
    font-weight: 600;
  }
  .meta {
    font-size: 12px;
    color: var(--text-2);
  }
  .acts {
    display: flex;
    gap: 8px;
    margin-top: 6px;
  }
  .pill {
    min-height: 44px;
    padding: 0 14px;
    border-radius: 22px;
    background: var(--chip);
    font-size: 13px;
    font-weight: 700;
  }
  .pill.danger {
    color: var(--danger-text);
  }
  .pill:disabled {
    opacity: 0.5;
  }
</style>
