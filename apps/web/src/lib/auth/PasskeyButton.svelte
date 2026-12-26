<script lang="ts">
/**
 * "Use a passkey instead": runs a passkey step-up (options from `POST /api/me/passkeys/step-up`,
 * prepared when the button appears so the browser prompt starts inside the tap) and hands the proof
 * to `onproof`, which sends it with the action and shows that action's own errors. Problems before
 * that (cancel, no passkey, offline) are shown here; a cancel shows nothing.
 */
import type { PasskeyProof } from "@soundbucket/api";
import { onMount } from "svelte";
import { passkeyApi } from "$lib/api/passkeys";
import Icon from "$lib/ui/Icon.svelte";
import { PreparedCeremony, passkeyText, proofFrom } from "./passkeys";

let {
  onproof,
  label = "Use a passkey instead",
  disabled = false,
  guard,
}: {
  onproof: (proof: PasskeyProof) => void | Promise<void>;
  label?: string;
  disabled?: boolean;
  /** Checked before the prompt; return false to stop (for example a form that is not filled in). */
  guard?: () => boolean;
} = $props();

const ceremony = new PreparedCeremony(() => passkeyApi.stepUpOptions());
let working = $state(false);
let error = $state("");
let mounted = false;

// A fresh ceremony for the next tap, unless the button is gone (the dialog closed).
function rearm() {
  if (mounted) ceremony.arm();
}

onMount(() => {
  mounted = true;
  ceremony.arm();
  return () => {
    mounted = false;
    ceremony.clear();
  };
});

async function tap() {
  if (working || disabled) return;
  if (guard && !guard()) return;
  working = true;
  error = "";
  let proof: PasskeyProof;
  try {
    proof = await proofFrom(ceremony);
  } catch (err) {
    error = passkeyText(err) ?? "";
    working = false;
    rearm();
    return;
  }
  try {
    await onproof(proof);
  } finally {
    working = false;
    rearm();
  }
}
</script>

<button type="button" class="btn-secondary pk" disabled={disabled || working} onclick={tap}>
  <Icon name="key" size={18} /><span>{label}</span>
</button>
{#if error}<p class="alert pkerr" role="alert">{error}</p>{/if}

<style>
  .pk { width: 100%; height: 48px; display: flex; align-items: center; justify-content: center; gap: 8px; }
  .pkerr { margin-top: 8px; }
</style>
