<script lang="ts">
import type { Pin } from "@soundbucket/api";
import { ApiError } from "$lib/api/client";
import { session } from "$lib/auth/session.svelte";
import Icon from "$lib/ui/Icon.svelte";
import Sheet from "$lib/ui/Sheet.svelte";
import { toast } from "$lib/ui/toast.svelte";
import { rowTitle } from "./layout";
import { homeLayout } from "./store.svelte";

/** "Pin to Home" / "Unpin from Home" for one thing. With several pinned rows, Pin asks which one. */
let { pin, class: cls = "btn-secondary" }: { pin: Pin; class?: string } = $props();

let choosing = $state(false);
let busy = $state(false);

$effect(() => {
  if (!session.offline) void homeLayout.load();
});

const pinned = $derived(homeLayout.isPinned(pin));

function message(err: unknown): string {
  if (err instanceof ApiError && err.isNetwork) return "You're offline";
  if (err instanceof ApiError && err.code === "row_full") return "That row is full";
  if (err instanceof ApiError && err.code === "layout_full")
    return "Home has no room for another row";
  return "Couldn't update Home. Try again.";
}

async function run(f: () => Promise<void>, done: string): Promise<void> {
  if (busy) return;
  busy = true;
  try {
    await f();
    toast.show(done);
  } catch (err) {
    toast.show(message(err));
  } finally {
    busy = false;
  }
}

async function click(): Promise<void> {
  if (pinned) return run(() => homeLayout.unpin(pin), "Unpinned from Home");
  // The server may know more pinned rows than this device has loaded.
  await homeLayout.load(true);
  if (homeLayout.pinnedRows.length > 1) choosing = true;
  else await run(() => homeLayout.pin(pin), "Pinned to Home");
}

async function choose(rowId: string): Promise<void> {
  choosing = false;
  await run(() => homeLayout.pin(pin, rowId), "Pinned to Home");
}
</script>

<button class={cls} aria-pressed={pinned} disabled={session.offline || busy} onclick={click}>
  <Icon name="bookmark" size={20} />
  {pinned ? "Unpin from Home" : "Pin to Home"}
</button>

<Sheet open={choosing} title="Pin to which row?" onclose={() => (choosing = false)}>
  <ul class="rows">
    {#each homeLayout.pinnedRows as r (r.id)}
      <li><button class="row" onclick={() => choose(r.id)}>{rowTitle(r)}</button></li>
    {/each}
  </ul>
</Sheet>

<style>
  .rows {
    list-style: none;
    margin: 0;
    padding: 0;
  }
  .row {
    width: 100%;
    min-height: 48px;
    text-align: left;
    font-size: 15px;
    font-weight: 600;
    padding: 0 4px;
    border-bottom: 1px solid var(--border);
  }
</style>
