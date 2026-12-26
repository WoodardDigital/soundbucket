<script lang="ts">
/**
 * After something that is meant to lock an intruder out (a new password, two-factor off, signing
 * other devices out): say how many passkeys can still sign in, and where to review them. Nothing for
 * none, or when passkeys are off on this server.
 */
import { session } from "./session.svelte";

let { count }: { count: number | null | undefined } = $props();
const show = $derived(
  typeof count === "number" && count > 0 && session.me?.passkeys?.available !== false,
);
</script>

{#if show}
  <p class="s pkleft" role="status" data-testid="passkeys-left">
    {count === 1 ? "1 passkey can" : `${count} passkeys can`} still sign in to your account, even
    after this change. <a class="link-accent" href="/library/account#passkeys">Review your passkeys</a>
    and remove any you don't recognise.
  </p>
{/if}

<style>
  .pkleft {
    margin: 8px 0 0;
    line-height: 1.4;
  }
</style>
