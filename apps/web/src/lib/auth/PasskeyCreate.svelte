<script lang="ts">
/**
 * The second step of adding a passkey: the browser prompt, then `POST /api/me/passkeys`. Gets the
 * registration options (fetched after the step-up) and starts `navigator.credentials.create` straight
 * from the tap. A cancel stays here silently; a device that already has one says so and stays (the
 * server has not seen the ceremony). Once the server has seen it, it is spent: `onrestart` sends the
 * person back to confirm it's them, with the reason.
 */
import type { PasskeyOptionsResponse, PasskeyView } from "@soundbucket/api";
import { onMount } from "svelte";
import { passkeyApi } from "$lib/api/passkeys";
import Icon from "$lib/ui/Icon.svelte";
import { loadWebAuthn, passkeyText, suggestedName, type WebAuthn } from "./passkeys";

let {
  options,
  ondone,
  onrestart,
  oncancel,
  cancelLabel = "Cancel",
}: {
  options: PasskeyOptionsResponse;
  ondone: (passkey: PasskeyView) => void;
  onrestart: (message: string) => void;
  oncancel: () => void;
  cancelLabel?: string;
} = $props();

let w: WebAuthn | null = null;
let busy = $state(false);
let error = $state("");

onMount(() => {
  // Loaded now so the tap can call the browser at once.
  loadWebAuthn().then(
    (m) => (w = m),
    () => undefined,
  );
});

async function create() {
  if (busy) return;
  busy = true;
  error = "";
  let response: Awaited<ReturnType<WebAuthn["createPasskey"]>>;
  try {
    const mod = w ?? (await loadWebAuthn());
    response = await mod.createPasskey(options.publicKey);
  } catch (err) {
    error = passkeyText(err, "register") ?? "";
    busy = false;
    return;
  }
  try {
    const r = await passkeyApi.register(options.ceremony, response, suggestedName(response));
    ondone(r.passkey);
  } catch (err) {
    onrestart(passkeyText(err, "register") ?? "Try again.");
  } finally {
    busy = false;
  }
}
</script>

<p class="s intro">Your device or password manager will ask where to save the passkey.</p>
{#if error}<p class="alert gap" role="alert">{error}</p>{/if}
<div class="btns">
  <button type="button" class="btn-secondary" onclick={oncancel}>{cancelLabel}</button>
  <button type="button" class="btn-primary make" disabled={busy} onclick={create}>
    <Icon name="key" size={18} /><span>Create passkey</span>
  </button>
</div>

<style>
  .s { font-size: 13px; color: var(--muted); line-height: 1.5; }
  .intro { margin-top: 8px; }
  .gap { margin-top: 12px; }
  .btns { display: flex; gap: 8px; margin-top: 16px; }
  .btns > button { flex: 1; height: 48px; }
  .make { display: flex; align-items: center; justify-content: center; gap: 8px; }
</style>
