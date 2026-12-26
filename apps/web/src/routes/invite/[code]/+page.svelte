<script lang="ts">
import { onMount } from "svelte";
import { goto } from "$app/navigation";
import { page } from "$app/state";
import { ApiError, api } from "$lib/api/client";
import { errorMessage } from "$lib/api/messages";
import PasskeyOffer from "$lib/auth/PasskeyOffer.svelte";
import PasswordField from "$lib/auth/PasswordField.svelte";
import { passkeySupport } from "$lib/auth/passkeys";
import { session } from "$lib/auth/session.svelte";
import Icon from "$lib/ui/Icon.svelte";

type State = "loading" | "valid" | "offer" | "expired" | "error";

let view = $state<State>("loading");
let loadError = $state("");
let username = $state("");
let password = $state("");
let confirm = $state("");
let busy = $state(false);
let error = $state("");

const code = $derived(page.params.code ?? "");
const mismatch = $derived(confirm.length > 0 && confirm !== password);
const ready = $derived(username.trim().length > 0 && password.length > 0 && confirm === password);

onMount(async () => {
  try {
    const r = await api.invite(code);
    view = r.valid ? "valid" : "expired";
  } catch (err) {
    if (err instanceof ApiError && (err.status === 410 || err.status === 404)) {
      view = "expired";
    } else {
      loadError = errorMessage(err, "invite");
      view = "error";
    }
  }
});

async function submit(e: Event) {
  e.preventDefault();
  if (busy || !ready) return;
  busy = true;
  error = "";
  try {
    const r = await api.acceptInvite(code, { username: username.trim(), password });
    await session.refresh();
    // Offer a passkey once, unless the session is restricted to two-factor enrolment.
    if (!r.mfaSetupRequired && passkeySupport(session.me?.passkeys) === "ok") {
      view = "offer";
      return;
    }
    password = confirm = "";
    await goto(r.mfaSetupRequired ? "/enrol" : "/");
  } catch (err) {
    if (err instanceof ApiError && err.status === 410) {
      view = "expired";
    } else {
      error = errorMessage(err, "invite");
    }
  } finally {
    busy = false;
  }
}
</script>

<svelte:head><title>Accept invite</title></svelte:head>

<main class="screen">
  {#if view === "loading"}
    <p class="muted" aria-live="polite">Checking your invite...</p>
  {:else if view === "offer"}
    <PasskeyOffer
      {password}
      ondone={() => {
        password = confirm = "";
        void goto("/");
      }} />
  {:else if view === "valid"}
    <h1 class="head">You're invited to SoundBucket</h1>
    <p class="lead">Choose a username and password to create your account.</p>

    {#if error}
      <div class="alert err" role="alert"><Icon name="alert" size={18} /><span>{error}</span></div>
    {/if}

    <form onsubmit={submit}>
      <div class="field first">
        <label for="newuser">Username</label>
        <input
          id="newuser"
          class="input"
          type="text"
          autocomplete="username"
          autocapitalize="none"
          spellcheck="false"
          placeholder="Choose a username"
          bind:value={username}
        />
      </div>
      <PasswordField id="newpw" label="Password" autocomplete="new-password" bind:value={password} />
      <div class="field">
        <label for="newpw2">Confirm password</label>
        <input
          id="newpw2"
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
      <button class="btn-primary submit" type="submit" disabled={!ready || busy}>
        {busy ? "Creating..." : "Create account"}
      </button>
    </form>
    <p class="howto"><a class="link-accent" href="/library/install">How to install the app</a></p>
  {:else if view === "expired"}
    <div class="expired" role="alert">
      <Icon name="alert" size={40} />
      <h1 class="head">This invite has expired</h1>
      <p class="lead nomargin">
        Invite links stop working after a while, and each one can be used once. Ask an admin to send
        you a new link.
      </p>
    </div>
    <a class="back" href="/login">Back to sign in</a>
  {:else}
    <div class="alert err" role="alert"><Icon name="alert" size={18} /><span>{loadError}</span></div>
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
  .muted {
    color: var(--muted);
    font-size: 14px;
  }
  .head {
    font-family: var(--font-display);
    font-size: 28px;
    font-weight: 700;
    letter-spacing: -0.02em;
    line-height: 1.15;
  }
  .lead {
    margin-top: 10px;
    font-size: 14px;
    line-height: 1.5;
    color: var(--text-2);
  }
  .nomargin {
    margin: 0;
  }
  .err {
    margin-top: 20px;
  }
  .first {
    margin-top: 28px;
  }
  .submit {
    margin-top: 24px;
  }
  .howto {
    margin-top: 16px;
    text-align: center;
    font-size: 13px;
  }
  .howto a {
    display: inline-flex;
    align-items: center;
    min-height: 48px;
  }
  .bad {
    margin-top: 6px;
    font-size: 12px;
    color: var(--danger-text);
  }
  .expired {
    display: flex;
    flex-direction: column;
    gap: 12px;
    color: var(--danger-text);
  }
  .expired .head {
    color: var(--text);
  }
  .expired .lead {
    color: var(--text-2);
  }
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
