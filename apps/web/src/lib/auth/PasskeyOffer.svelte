<script lang="ts">
/**
 * Shown once after an invite or first-run account is created (and the session is not restricted):
 * "Add a passkey" or "Not now". The password just typed, still in memory, is the step-up proof; it
 * is never kept beyond this screen. Skipping is always fine: Account & security has the same.
 */
import type { PasskeyOptionsResponse, PasskeyView } from "@soundbucket/api";
import { passkeyApi } from "$lib/api/passkeys";
import Icon from "$lib/ui/Icon.svelte";
import PasskeyCreate from "./PasskeyCreate.svelte";
import { passkeyText } from "./passkeys";

let { password, ondone }: { password: string; ondone: () => void } = $props();

let options = $state<PasskeyOptionsResponse | null>(null);
let added = $state<PasskeyView | null>(null);
let busy = $state(false);
let error = $state("");

async function start() {
  if (busy) return;
  busy = true;
  error = "";
  try {
    options = await passkeyApi.registerOptions({ currentPassword: password });
  } catch (err) {
    error = passkeyText(err, "register") ?? "";
  } finally {
    busy = false;
  }
}
</script>

<section class="offer" aria-labelledby="pk-offer-title">
  <span class="ico" aria-hidden="true"><Icon name="key" size={28} /></span>
  <h1 id="pk-offer-title" class="head">{added ? "Passkey added" : "Sign in faster next time"}</h1>
  {#if added}
    <p class="lead" role="status">“{added.name}” is ready. You can rename or remove it in Account &amp; security.</p>
    <button class="btn-primary wide" type="button" onclick={ondone}>Continue</button>
  {:else if options}
    <PasskeyCreate
      {options}
      ondone={(p) => (added = p)}
      onrestart={(m) => ((options = null), (error = m))}
      oncancel={ondone}
      cancelLabel="Not now" />
  {:else}
    <p class="lead">
      Add a passkey to sign in with your fingerprint, face or screen lock. You can also do this later
      in Account &amp; security.
    </p>
    {#if error}<p class="alert" role="alert">{error}</p>{/if}
    <div class="btns">
      <button class="btn-secondary" type="button" onclick={ondone}>Not now</button>
      <button class="btn-primary" type="button" disabled={busy} onclick={start}>Add a passkey</button>
    </div>
  {/if}
</section>

<style>
  .offer { display: flex; flex-direction: column; gap: 12px; }
  .ico { width: 56px; height: 56px; border-radius: 16px; background: var(--chip); color: var(--accent-text); display: flex; align-items: center; justify-content: center; }
  .head { font-family: var(--font-display); font-size: 24px; font-weight: 700; letter-spacing: -0.01em; margin: 8px 0 0; }
  .lead { font-size: 14px; line-height: 1.5; color: var(--text-2); margin: 0; }
  .btns { display: flex; gap: 8px; margin-top: 8px; }
  .btns > button, .wide { flex: 1; height: 48px; }
</style>
