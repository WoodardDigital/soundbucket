<script lang="ts">
import { onMount } from "svelte";
import { goto } from "$app/navigation";
import { page } from "$app/state";
import { ApiError, api } from "$lib/api/client";
import { errorMessage } from "$lib/api/messages";
import PasskeysLeft from "$lib/auth/PasskeysLeft.svelte";
import PasswordField from "$lib/auth/PasswordField.svelte";
import { passkeysLeft } from "$lib/auth/passkeys";
import Icon from "$lib/ui/Icon.svelte";

type View = "form" | "done" | "expired";

let view = $state<View>("form");
let password = $state("");
let confirm = $state("");
let busy = $state(false);
let error = $state("");
let left = $state<number | null>(null);

const token = $derived(page.params.token ?? "");
const mismatch = $derived(confirm.length > 0 && confirm !== password);
const ready = $derived(password.length > 0 && confirm === password);

onMount(() => {
  if (!token) view = "expired";
});

async function submit(e: Event) {
  e.preventDefault();
  if (busy || !ready) return;
  busy = true;
  error = "";
  try {
    const res = await api.resetPassword(token, password);
    // Passkeys survive a reset: when there are any, say so before moving on (the count comes from
    // the server; there is no session here to read it from).
    left = passkeysLeft(res);
    if (left) view = "done";
    else await goto("/login?reset=1");
  } catch (err) {
    if (err instanceof ApiError && (err.status === 410 || err.code === "invalid_reset_token")) {
      view = "expired";
    } else {
      error = errorMessage(err, "password");
    }
  } finally {
    busy = false;
  }
}
</script>

<svelte:head><title>Set your password</title></svelte:head>

<main class="screen">
  {#if view === "form"}
    <h1 class="head">Set your password</h1>
    <p class="lead">Choose a new password for your SoundBucket account.</p>

    {#if error}
      <div class="alert err" role="alert"><Icon name="alert" size={18} /><span>{error}</span></div>
    {/if}

    <form onsubmit={submit}>
      <div class="first">
        <PasswordField
          id="resetpw"
          label="New password"
          autocomplete="new-password"
          placeholder="New password"
          bind:value={password}
        />
      </div>
      <div class="field">
        <label for="resetpw2">Confirm password</label>
        <input
          id="resetpw2"
          class="input"
          class:invalid={mismatch}
          type="password"
          autocomplete="new-password"
          placeholder="Confirm password"
          aria-describedby={mismatch ? "mismatch" : undefined}
          bind:value={confirm}
        />
        {#if mismatch}<p class="bad" id="mismatch">Passwords do not match.</p>{/if}
      </div>
      <p class="rules">Use 12 to 256 characters, and not your username.</p>
      <button class="btn-primary submit" type="submit" disabled={!ready || busy}>
        {busy ? "Saving..." : "Set password"}
      </button>
    </form>
  {:else if view === "done"}
    <h1 class="head">Password set</h1>
    <p class="lead">Sign in with your new password.</p>
    <PasskeysLeft count={left} />
    <a class="back" href="/login?reset=1">Continue to sign in</a>
  {:else}
    <div class="expired" role="alert">
      <Icon name="alert" size={40} />
      <h1 class="head">This link has expired</h1>
      <p class="lead nomargin">
        Password links stop working after a while, and each one can be used once. Ask an admin to
        send you a new link.
      </p>
    </div>
    <a class="back" href="/login">Back to sign in</a>
  {/if}
</main>

<style>
  .screen {
    min-height: 100dvh;
    max-width: 440px;
    margin: 0 auto;
    padding: 56px 24px 24px;
    display: flex;
    flex-direction: column;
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
  .head { font-family: var(--font-display); font-size: 28px; font-weight: 700; letter-spacing: -0.02em; line-height: 1.15; }
  .lead { margin-top: 10px; font-size: 14px; line-height: 1.5; color: var(--text-2); }
  .nomargin { margin: 0; }
  .err { margin-top: 20px; }
  .first { margin-top: 28px; }
  .rules { margin-top: 8px; font-size: 12px; color: var(--muted); }
  .submit { margin-top: 24px; }
  .bad { margin-top: 6px; font-size: 12px; color: var(--danger-text); }
  .expired { display: flex; flex-direction: column; gap: 12px; color: var(--danger-text); }
  .expired .head { color: var(--text); }
  .expired .lead { color: var(--text-2); }
  .back {
    margin-top: 28px;
    height: 52px;
    padding: 0 20px;
    border-radius: 12px;
    border: 1px solid var(--border);
    font-size: 16px;
    font-weight: 600;
    display: flex;
    align-items: center;
    justify-content: center;
  }
</style>
