<script lang="ts">
import type { AdminLidarrStatus } from "@soundbucket/api";
import { onMount } from "svelte";
import { api } from "../api/client";
import { ageText } from "../requests/status";
import { requestsStore } from "../requests/store.svelte";

/** Admin → Requests: is Lidarr reachable and set up, with a plain-language fix for each problem. */
let status = $state<AdminLidarrStatus | null>(null);
let error = $state<string | null>(null);
let busy = $state(false);

async function load(): Promise<void> {
  busy = true;
  error = null;
  try {
    status = await api.adminLidarr();
  } catch {
    error = "Couldn't read Lidarr's status.";
  } finally {
    busy = false;
  }
}

onMount(() => void load());

type Check = { label: string; ok: boolean; detail: string; fix?: string };

const checks = $derived.by<Check[]>(() => {
  const s = status;
  if (!s) return [];
  const out: Check[] = [];
  if (!s.reachable) {
    const fix =
      s.error === "lidarr_auth"
        ? "Lidarr turned the API key down. Check the Lidarr API key setting."
        : s.error === "lidarr_unavailable"
          ? "Can't reach Lidarr. Check that it is running and that the connection between the servers is up."
          : "Lidarr answered with an error. Check Lidarr's own log.";
    out.push({ label: "Lidarr", ok: false, detail: "Not reachable", fix });
    return out;
  }
  out.push({
    label: "Lidarr",
    ok: true,
    detail: s.version ? `Connected · version ${s.version}` : "Connected",
  });
  out.push(
    s.rootFolderOk
      ? { label: "Music folder", ok: true, detail: "Matches Lidarr's root folder" }
      : {
          label: "Music folder",
          ok: false,
          detail: "Doesn't match",
          fix: "The root folder in the settings isn't one of Lidarr's root folders. Make the two paths match.",
        },
  );
  for (const [label, p] of [
    ["Quality profile", s.qualityProfile],
    ["Metadata profile", s.metadataProfile],
  ] as const) {
    out.push(
      p.ok
        ? { label, ok: true, detail: p.name ?? "Lidarr's first profile" }
        : {
            label,
            ok: false,
            detail: p.name ? `"${p.name}" not found` : "Not found",
            fix: "Create a profile with that name in Lidarr, or change the name in the settings.",
          },
    );
  }
  if (s.webhookEnabled === false) {
    out.push({
      label: "Instant pickup",
      ok: false,
      detail: "Off",
      fix: "No webhook password is set, so new music appears with the next scheduled scan instead of within a minute.",
    });
  } else if (!s.lastWebhook) {
    out.push({
      label: "Instant pickup",
      ok: false,
      detail: "No message from Lidarr yet",
      fix: "In Lidarr, open Settings, Connect, pick the SoundBucket webhook and press Test.",
    });
  } else {
    out.push({
      label: "Instant pickup",
      ok: true,
      detail: `Last message: ${s.lastWebhook.event} · ${ageText(s.lastWebhook.at)}`,
    });
  }
  return out;
});
</script>

<section class="card" aria-labelledby="lidarr-h">
  <div class="head">
    <h2 id="lidarr-h" class="h2">Lidarr</h2>
    <button class="pill" disabled={busy} onclick={() => void load()}>Check again</button>
  </div>

  {#if error}
    <p class="err" role="alert">{error}</p>
  {:else if !status}
    <p class="note" aria-busy="true">Checking…</p>
  {:else if !status.configured}
    <p class="note">Lidarr isn't set up on this server, so album requests are off.</p>
  {:else}
    <ul class="checks">
      {#each checks as c (c.label)}
        <li class="check" class:bad={!c.ok}>
          <span class="mark" aria-hidden="true">{c.ok ? "✓" : "!"}</span>
          <span class="body">
            <span class="lab">{c.label}</span>
            <span class="det">{c.detail}</span>
            {#if c.fix}<span class="fix">{c.fix}</span>{/if}
          </span>
        </li>
      {/each}
    </ul>
    <p class="counts">
      <span>{status.openRequests} open {status.openRequests === 1 ? "request" : "requests"}</span>
      <span>·</span>
      <span>{status.pendingApproval} waiting for approval</span>
    </p>
  {/if}
  {#if requestsStore.canApprove}
    <a class="link" href="/admin/requests">Open the request queue</a>
  {/if}
</section>

<style>
  .card {
    margin: 8px 16px;
    padding: 12px 14px;
    background: var(--surface-2);
    border-radius: 8px;
  }
  .head {
    display: flex;
    align-items: center;
    justify-content: space-between;
  }
  .h2 {
    font-family: var(--font-display);
    font-size: 18px;
    font-weight: 700;
    margin: 0;
  }
  .pill {
    min-height: 44px;
    padding: 0 14px;
    border-radius: 22px;
    background: var(--chip);
    font-size: 13px;
    font-weight: 700;
  }
  .note,
  .err {
    margin: 8px 0;
    font-size: 13px;
    color: var(--muted);
  }
  .err {
    color: var(--danger-text);
  }
  .checks {
    list-style: none;
    margin: 8px 0 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  .check {
    display: flex;
    gap: 10px;
  }
  .mark {
    width: 22px;
    height: 22px;
    flex: none;
    border-radius: 50%;
    display: flex;
    align-items: center;
    justify-content: center;
    font-size: 12px;
    font-weight: 700;
    background: var(--ok-bg);
    color: var(--ok);
  }
  .check.bad .mark {
    background: var(--bad-bg);
    color: var(--danger-link);
  }
  .body {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
  }
  .lab {
    font-size: 14px;
    font-weight: 600;
  }
  .det {
    font-size: 13px;
    color: var(--text-2);
  }
  .fix {
    font-size: 12px;
    line-height: 1.5;
    color: var(--muted);
  }
  .counts {
    margin: 12px 0 0;
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    font-size: 13px;
    color: var(--text-2);
  }
  .link {
    display: inline-flex;
    align-items: center;
    min-height: 44px;
    margin-top: 6px;
    font-size: 14px;
    font-weight: 700;
    color: var(--accent-text);
  }
</style>
