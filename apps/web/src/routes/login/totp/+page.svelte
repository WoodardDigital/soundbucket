<script lang="ts">
import { onMount } from "svelte";
import { goto } from "$app/navigation";
import { ApiError, api } from "$lib/api/client";
import { errorMessage } from "$lib/api/messages";
import { nav, nextFromLocation, withNext } from "$lib/auth/next";
import { session } from "$lib/auth/session.svelte";
import TotpBoxes from "$lib/auth/TotpBoxes.svelte";
import Icon from "$lib/ui/Icon.svelte";

let recovery = $state(false);
let recoveryCode = $state("");
let busy = $state(false);
let error = $state("");
let locked = $state(false);
let boxes = $state<ReturnType<typeof TotpBoxes>>();

onMount(() => {
  // A reload loses the in-memory challenge: start again.
  if (!session.challenge) goto("/login?expired=1");
});

async function verify(input: { code?: string; recoveryCode?: string }) {
  const challenge = session.challenge;
  if (!challenge) {
    await goto("/login?expired=1");
    return;
  }
  if (busy || locked) return;
  busy = true;
  error = "";
  try {
    const r = await api.loginMfa(challenge, input);
    await session.refresh();
    const next = nextFromLocation();
    if (r.mfaSetupRequired) await goto(withNext("/enrol", next));
    else if (next) nav.hard(next);
    else await goto("/");
  } catch (err) {
    if (err instanceof ApiError && err.status === 401 && err.code === "invalid_challenge") {
      session.challenge = null;
      await goto("/login?expired=1");
      return;
    }
    locked = err instanceof ApiError && err.status === 429;
    error = errorMessage(err, "mfa");
    if (!recovery) boxes?.clear();
  } finally {
    busy = false;
  }
}

function submitRecovery(e: Event) {
  e.preventDefault();
  const v = recoveryCode.trim();
  if (v) verify({ recoveryCode: v });
}
</script>

<svelte:head><title>Two-factor sign-in</title></svelte:head>

<main class="screen">
  <a class="back" href="/login" aria-label="Back to sign in"><Icon name="back" /></a>
  <h1 class="page-title">Two-factor sign-in</h1>
  <p class="prompt">
    {recovery
      ? "Enter one of the recovery codes you saved when you set up two-factor sign-in."
      : "Enter the 6-digit code from your authenticator app."}
  </p>

  {#if error}
    <div class="alert err" role="alert"><Icon name="alert" size={18} /><span>{error}</span></div>
  {/if}

  <div class="body">
    {#if !recovery}
      <span class="label" id="code-label">6-digit code</span>
      <TotpBoxes bind:this={boxes} oncomplete={(code) => verify({ code })} disabled={busy || locked} invalid={!!error} />
      <p class="help">From your authenticator app. It changes every 30 seconds.</p>
    {:else}
      <form onsubmit={submitRecovery}>
        <label class="label" for="recovery">Recovery code</label>
        <input
          id="recovery"
          class="input mono"
          class:invalid={!!error}
          type="text"
          autocomplete="off"
          autocapitalize="none"
          spellcheck="false"
          placeholder="xxxx-xxxx-xxxx"
          disabled={locked}
          bind:value={recoveryCode}
        />
        <p class="help">Each recovery code works once.</p>
        <button class="btn-primary verify" type="submit" disabled={busy || locked || !recoveryCode.trim()}>
          Verify
        </button>
      </form>
    {/if}
  </div>

  <button
    type="button"
    class="toggle link-accent"
    onclick={() => {
      recovery = !recovery;
      error = "";
      locked = false;
    }}
  >
    {recovery ? "Use authenticator code instead" : "Use a recovery code instead"}
  </button>
</main>

<style>
  .screen {
    min-height: 100dvh;
    max-width: 440px;
    margin: 0 auto;
    padding: 8px 24px 24px;
  }
  @media (min-width: 700px) {
    .screen {
      min-height: 0;
      margin: 48px auto;
      background: var(--surface);
      border-radius: var(--radius-card);
      box-shadow: var(--card-shadow);
    }
  }
  .back {
    margin-left: -16px;
    width: 48px;
    height: 48px;
    display: flex;
    align-items: center;
    justify-content: center;
  }
  .page-title {
    margin-top: 16px;
    letter-spacing: -0.01em;
  }
  .prompt {
    margin-top: 8px;
    font-size: 14px;
    line-height: 1.5;
    color: var(--text-2);
  }
  .err {
    margin-top: 24px;
  }
  .body {
    margin-top: 24px;
  }
  .help {
    margin-top: 8px;
    font-size: 12px;
    color: var(--muted);
  }
  .verify {
    margin-top: 24px;
  }
  .toggle {
    margin-top: 16px;
    width: 100%;
    height: 48px;
    font-size: 14px;
  }
  .label {
    display: block;
    font-size: 13px;
    font-weight: 600;
    color: var(--text-2);
    margin: 0 0 6px;
  }
</style>
