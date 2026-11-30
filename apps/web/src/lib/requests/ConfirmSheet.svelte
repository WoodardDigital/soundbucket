<script lang="ts">
import type { MusicRequestMode } from "@soundbucket/api";
import Sheet from "../ui/Sheet.svelte";

/**
 * "Ask for <album>?" before a request is made. Two wordings: `approval` (an admin decides first)
 * and `auto` (it is fetched at once). `remaining` is how many requests are left today (null: no limit).
 */
let {
  open,
  title,
  artist,
  mode,
  remaining,
  busy = false,
  error = null,
  onconfirm,
  onclose,
}: {
  open: boolean;
  title: string;
  artist: string;
  mode: MusicRequestMode;
  remaining: number | null;
  busy?: boolean;
  error?: string | null;
  onconfirm: () => void;
  onclose: () => void;
} = $props();

const approval = $derived(mode === "approval");
</script>

<Sheet {open} title={approval ? "Ask for this album?" : "Request this album?"} {onclose}>
  <p class="q">
    Ask for <strong>{title}</strong> by <strong>{artist}</strong>? It usually takes minutes to hours.
    {approval ? "Your admin approves requests first." : "It will be fetched automatically."}
  </p>
  {#if remaining !== null}
    <p class="left" data-testid="remaining">
      {remaining === 1 ? "1 request left today." : `${remaining} requests left today.`}
    </p>
  {/if}
  {#if error}<p class="err" role="alert">{error}</p>{/if}
  <div class="btns">
    <button class="btn-secondary" onclick={onclose}>Not now</button>
    <button class="btn-primary" disabled={busy || remaining === 0} onclick={onconfirm}>
      {approval ? "Ask for it" : "Request"}
    </button>
  </div>
</Sheet>

<style>
  .q {
    margin: 8px 0 4px;
    font-size: 15px;
    line-height: 1.5;
  }
  .left {
    margin: 4px 0 0;
    font-size: 13px;
    color: var(--muted);
  }
  .err {
    margin: 8px 0 0;
    font-size: 13px;
    color: var(--danger-text);
  }
  .btns {
    display: flex;
    gap: 12px;
    margin-top: 16px;
  }
  .btns > * {
    flex: 1;
  }
</style>
