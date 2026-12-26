<script lang="ts">
/**
 * The step-up dialog (see `step-up.svelte.ts`). Mount one on any page that calls `withStepUp`. It
 * asks for exactly the factors the server named, and its fields are emptied whenever it closes.
 */
import type { PasskeyProof } from "@soundbucket/api";
import Sheet from "$lib/ui/Sheet.svelte";
import PasskeyButton from "./PasskeyButton.svelte";
import { passkeySupport } from "./passkeys";
import { session } from "./session.svelte";
import { answerStepUp, stepUp } from "./step-up.svelte";

let password = $state("");
let code = $state("");

const needsTotp = $derived(stepUp.factors.includes("totp"));
// The server lists `passkey` when one of the caller's passkeys works here; it alone is enough.
const canPasskey = $derived(
  stepUp.factors.includes("passkey") && passkeySupport(session.me?.passkeys) === "ok",
);

function usePasskey(passkey: PasskeyProof) {
  if (!stepUp.busy) answerStepUp({ kind: "passkey", passkey });
}

// Nothing typed here outlives the dialog; a wrong answer also clears the code.
$effect(() => {
  if (!stepUp.open) {
    password = "";
    code = "";
  }
});
$effect(() => {
  if (stepUp.error) code = "";
});

// Leaving the page with the dialog open counts as Cancel, so a waiting call never hangs.
$effect(() => () => answerStepUp(null));

function submit(e: SubmitEvent) {
  e.preventDefault();
  if (stepUp.busy || !password || (needsTotp && !code.trim())) return;
  answerStepUp({
    kind: "password",
    password,
    ...(needsTotp ? { totpCode: code.replace(/\s+/g, "") } : {}),
  });
}
</script>

<Sheet open={stepUp.open} title="Confirm it's you" onclose={() => answerStepUp(null)}>
  <form onsubmit={submit}>
    {#if canPasskey}
      <div class="pkrow">
        <PasskeyButton onproof={usePasskey} disabled={stepUp.busy} />
      </div>
    {/if}
    <p class="s intro">
      {needsTotp
        ? "Enter your own password and a current code from your authenticator to continue."
        : "Enter your own password to continue."}
    </p>
    <div class="field">
      <label for="stepup-pw">Your password</label>
      <input
        id="stepup-pw"
        class="input"
        type="password"
        autocomplete="current-password"
        aria-describedby={stepUp.error ? "stepup-err" : undefined}
        bind:value={password}
        required />
    </div>
    {#if needsTotp}
      <div class="field">
        <label for="stepup-code">Authenticator code</label>
        <input
          id="stepup-code"
          class="input mono"
          inputmode="numeric"
          autocomplete="one-time-code"
          aria-describedby={stepUp.error ? "stepup-err" : undefined}
          bind:value={code}
          required />
      </div>
    {/if}
    {#if stepUp.error}<p id="stepup-err" class="alert gap" role="alert">{stepUp.error}</p>{/if}
    <div class="btns">
      <button type="button" class="btn-secondary" onclick={() => answerStepUp(null)}>Cancel</button>
      <button type="submit" class="btn-primary" disabled={stepUp.busy}>Confirm</button>
    </div>
  </form>
</Sheet>

<style>
  .s { font-size: 13px; color: var(--muted); line-height: 1.5; }
  .intro { margin-top: 8px; }
  .pkrow { margin-top: 8px; }
  .gap { margin-top: 12px; }
  .btns { display: flex; gap: 8px; margin-top: 16px; }
  .btns > :global(button) { flex: 1; }
</style>
