<script lang="ts">
import type { ShareOut } from "@soundbucket/api";
import { onMount } from "svelte";
import { goto } from "$app/navigation";
import { ApiError, api } from "$lib/api/client";
import { errorMessage } from "$lib/api/messages";
import { copyLink } from "$lib/shares/copy";
import ShareRow from "$lib/shares/ShareRow.svelte";
import { sharesStore } from "$lib/shares/store.svelte";
import { absoluteShareUrl } from "$lib/shares/text";
import Icon from "$lib/ui/Icon.svelte";
import Sheet from "$lib/ui/Sheet.svelte";
import { toast } from "$lib/ui/toast.svelte";

let loaded = $state(false);
let error = $state<string | null>(null);
let shares = $state<ShareOut[]>([]);
let confirming = $state<ShareOut | null>(null);
let busy = $state(false);
let sheetError = $state<string | null>(null);

const limits = $derived(sharesStore.limits);

async function load() {
  error = null;
  loaded = false;
  try {
    const res = await api.shares();
    sharesStore.limits = res.limits;
    shares = res.shares;
  } catch (err) {
    error = errorMessage(err);
  }
  loaded = true;
}

async function revoke() {
  const s = confirming;
  if (!s || busy) return;
  busy = true;
  sheetError = null;
  try {
    await api.revokeShare(s.id);
    shares = shares.filter((x) => x.id !== s.id);
    confirming = null;
    toast.show("Link removed. It no longer works.");
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) {
      shares = shares.filter((x) => x.id !== s.id);
      confirming = null;
    } else {
      sheetError = errorMessage(err);
    }
  } finally {
    busy = false;
  }
}

function back() {
  if (history.length > 1) history.back();
  else void goto("/library");
}

onMount(() => {
  void load();
});
</script>

<svelte:head><title>My shares · SoundBucket</title></svelte:head>

<div class="wrap">
  <header>
    <button class="backbtn" aria-label="Back" onclick={back}><Icon name="back" /></button>
    <h1 class="page-title">My shares</h1>
  </header>

  {#if !loaded}
    <p class="hint" aria-busy="true">Loading…</p>
  {:else if error}
    <div class="pad"><div class="alert" role="alert"><Icon name="alert" size={20} />{error}</div></div>
    <div class="pad"><button class="btn-secondary" onclick={() => void load()}>Try again</button></div>
  {:else if limits && !limits.enabled}
    <p class="hint">Sharing is turned off on this server.</p>
  {:else}
    {#if shares.length === 0}
      <div class="empty" data-testid="no-shares">
        <h2 class="h2">Share a clip</h2>
        <p>
          Share a short part of a song, a podcast episode, an audiobook or a sermon. You pick where it starts and
          ends, and you get a link to send to a friend. They can listen to the clip on a simple page, without an
          account. They never get the whole file.
        </p>
        <p>
          Find <strong>Share a clip</strong> in the ⋯ menu of a song, on an episode, on an audiobook or sermon page,
          or in the full-screen player. To share a whole playlist, open it and choose <strong>Share playlist</strong>
          in its ⋯ menu.
        </p>
      </div>
    {:else}
      <p class="note">
        Anyone with a link below can listen to its clip or playlist. Links stop working after {limits?.ttlDays ?? 30} days,
        or as soon as you revoke them.
      </p>
      <ul class="list" aria-label="My shared clips">
        {#each shares as s (s.id)}
          <ShareRow share={s} oncopy={(x) => void copyLink(absoluteShareUrl(x.url))} onrevoke={(x) => { sheetError = null; confirming = x; }} />
        {/each}
      </ul>
    {/if}
    <p class="note fine">
      Sharing only ever makes a copy of the part you pick, or of the songs in the playlist. Revoking a link
      deletes those copies, and the link then shows a page saying it has ended.
    </p>
  {/if}
</div>

<Sheet open={confirming !== null} title="Revoke this link?" onclose={() => { if (!busy) confirming = null; }}>
  <p class="q">
    The link to <strong>{confirming?.title}</strong> will stop working right away for everyone who has it.
  </p>
  {#if sheetError}<p class="alert gap" role="alert">{sheetError}</p>{/if}
  <div class="btns">
    <button type="button" class="btn-secondary" disabled={busy} onclick={() => (confirming = null)}>Keep it</button>
    <button type="button" class="btn-danger" disabled={busy} onclick={() => void revoke()}>Revoke</button>
  </div>
</Sheet>

<style>
  .wrap { padding: 8px 0 24px; }
  @media (min-width: 700px) { .wrap { max-width: var(--col); margin: 0 auto; } }
  header { display: flex; align-items: center; gap: 4px; padding: 0 16px 0 8px; }
  header :global(.page-title) { font-size: 22px; }
  .backbtn { width: 48px; height: 48px; flex: none; display: flex; align-items: center; justify-content: center; border-radius: 50%; }
  .pad { padding: 8px 16px 0; }
  .hint { margin: 48px 16px; text-align: center; color: var(--muted); font-size: 14px; }
  .empty { margin: 16px 16px 0; color: var(--text-2); font-size: 14px; line-height: 1.6; }
  .empty p { margin: 8px 0 0; }
  .h2 { margin: 8px 0 0; font-family: var(--font-display); font-size: 18px; font-weight: 700; color: var(--text); }
  .note { margin: 12px 16px 8px; font-size: 13px; line-height: 1.5; color: var(--muted); }
  .note.fine { font-size: 12px; margin-top: 20px; }
  .list { list-style: none; margin: 4px 0 0; padding: 0; border-top: 1px solid var(--surface-2); }
  .q { margin: 0; font-size: 14px; line-height: 1.5; color: var(--text-2); }
  .gap { margin-top: 12px; }
  .btns { display: flex; gap: 8px; margin-top: 16px; }
  .btns > :global(button) { flex: 1; height: 48px; }
</style>
