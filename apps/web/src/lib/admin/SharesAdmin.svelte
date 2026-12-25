<script lang="ts">
import type { AdminShareOut } from "@soundbucket/api";
import { onMount } from "svelte";
import { ApiError, api } from "$lib/api/client";
import { errorMessage } from "$lib/api/messages";
import { copyLink } from "$lib/shares/copy";
import ShareRow from "$lib/shares/ShareRow.svelte";
import { absoluteShareUrl } from "$lib/shares/text";
import Sheet from "$lib/ui/Sheet.svelte";
import { toast } from "$lib/ui/toast.svelte";

let loaded = $state(false);
let error = $state<string | null>(null);
let shares = $state<AdminShareOut[]>([]);
let next = $state<string | null>(null);
let filter = $state("");
let loadingMore = $state(false);
let confirming = $state<AdminShareOut | null>(null);
let busy = $state(false);
let sheetError = $state<string | null>(null);
/** Everyone seen so far, so the filter still lists a person after their links are filtered away. */
let people = $state<[string, string][]>([]);

async function load(more = false) {
  if (more) loadingMore = true;
  else {
    error = null;
    loaded = false;
  }
  try {
    const res = await api.adminShares({
      ...(filter ? { userId: filter } : {}),
      ...(more && next ? { cursor: next } : {}),
    });
    shares = more ? [...shares, ...res.shares] : res.shares;
    next = res.nextCursor;
    const known = new Map(people);
    for (const s of res.shares) known.set(s.userId, s.username);
    people = [...known.entries()].sort((a, b) => a[1].localeCompare(b[1]));
  } catch (err) {
    error = errorMessage(err);
  } finally {
    loaded = true;
    loadingMore = false;
  }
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
    toast.show(`Link removed for ${s.username}.`);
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

onMount(() => {
  void load();
});
</script>

{#if !loaded}
  <p class="empty" aria-busy="true">Loading…</p>
{:else if error}
  <div class="pad"><div class="alert" role="alert">{error}</div></div>
  <div class="pad"><button class="btn-secondary" onclick={() => void load()}>Try again</button></div>
{:else}
  <h2 class="h2">Shared clips</h2>
  <p class="note">
    Links members have made to a part of a song, episode, audiobook or sermon, or to a whole playlist.
    Anyone with a link can listen to it. Revoking one stops it at once.
  </p>
  {#if people.length > 1 || filter}
    <div class="field">
      <label for="share-user">Show</label>
      <select id="share-user" bind:value={filter} onchange={() => void load()}>
        <option value="">Everyone</option>
        {#each people as [id, name] (id)}<option value={id}>{name}</option>{/each}
      </select>
    </div>
  {/if}
  {#if shares.length === 0}
    <p class="note" data-testid="no-shares">Nobody has an active link.</p>
  {:else}
    <ul class="list" aria-label="Shared clips">
      {#each shares as s (s.id)}
        <ShareRow share={s} oncopy={(x) => void copyLink(absoluteShareUrl(x.url))} onrevoke={() => { sheetError = null; confirming = s; }} />
      {/each}
    </ul>
    {#if next}
      <div class="pad"><button class="btn-secondary" disabled={loadingMore} onclick={() => void load(true)}>Show more</button></div>
    {/if}
  {/if}

  <Sheet open={confirming !== null} title="Revoke this link?" onclose={() => { if (!busy) confirming = null; }}>
    <p class="meta">
      The link to {confirming?.title}, shared by {confirming?.username}, will stop working right away.
    </p>
    {#if sheetError}<p class="alert gap" role="alert">{sheetError}</p>{/if}
    <div class="btns">
      <button type="button" class="btn-secondary" disabled={busy} onclick={() => (confirming = null)}>Keep it</button>
      <button type="button" class="btn-danger" disabled={busy} onclick={() => void revoke()}>Revoke</button>
    </div>
  </Sheet>
{/if}

<style>
  .pad { padding: 8px 16px 0; }
  .empty { margin: 48px 16px; text-align: center; color: var(--muted); font-size: 14px; }
  .h2 { margin: 24px 16px 6px; font-family: var(--font-display); font-size: 18px; font-weight: 700; }
  .note { margin: 0 16px 8px; font-size: 13px; line-height: 1.5; color: var(--muted); }
  .meta { margin: 0; font-size: 13px; color: var(--text-2); line-height: 1.5; }
  .field { padding: 6px 16px; display: flex; flex-direction: column; gap: 6px; }
  .field label { font-size: 13px; font-weight: 600; color: var(--text-2); }
  select { height: 44px; border-radius: 6px; border: 1px solid var(--border); background: var(--chip); color: var(--text); padding: 0 12px; font-size: 14px; }
  .list { list-style: none; margin: 4px 0 0; padding: 0; }
  .gap { margin-top: 12px; }
  .btns { display: flex; gap: 8px; margin-top: 16px; }
  .btns > :global(button) { flex: 1; height: 48px; }
</style>
