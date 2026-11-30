<script lang="ts">
import { goto } from "$app/navigation";
import { page } from "$app/state";
import { api } from "$lib/api/client";
import { errorMessage } from "$lib/api/messages";
import { inviteCode } from "$lib/auth/invite";
import { nav, nextFromLocation, withNext } from "$lib/auth/next";
import PasswordField from "$lib/auth/PasswordField.svelte";
import { session } from "$lib/auth/session.svelte";
import Icon from "$lib/ui/Icon.svelte";

let username = $state("");
let password = $state("");
let busy = $state(false);
let error = $state(
  page.url.searchParams.get("expired") ? "That sign-in expired. Start again." : "",
);
const note = page.url.searchParams.get("reset")
  ? "Password saved. Sign in with your new password."
  : "";
let inviteOpen = $state(false);
let inviteInput = $state("");

async function submit(e: Event) {
  e.preventDefault();
  if (busy || !username || !password) return;
  busy = true;
  error = "";
  try {
    const r = await api.login(username.trim(), password);
    // A connection that sent the browser here (`/oauth/authorize`): carry on there afterwards.
    const next = nextFromLocation();
    if ("mfa" in r) {
      session.challenge = r.mfa.challenge;
      await goto(withNext("/login/totp", next));
      return;
    }
    await session.refresh();
    if (r.session.mfaSetupRequired) await goto(withNext("/enrol", next));
    else if (next) nav.hard(next);
    else await goto("/");
  } catch (err) {
    error = errorMessage(err, "login");
  } finally {
    busy = false;
  }
}

function openInvite(e: Event) {
  e.preventDefault();
  const code = inviteCode(inviteInput);
  if (code) goto(`/invite/${encodeURIComponent(code)}`);
}
</script>

<svelte:head><title>Sign in</title></svelte:head>

<main class="screen">
  <div class="brand">
    <svg viewBox="0 0 40 40" class="logo" aria-hidden="true"><path d="M8 14h24l-2.5 20a3 3 0 0 1-3 2.5h-13a3 3 0 0 1-3-2.5z" fill="none" stroke="var(--accent)" stroke-width="2.5" stroke-linejoin="round" /><path d="M11 14c0-5 4-8 9-8s9 3 9 8" fill="none" stroke="var(--accent)" stroke-width="2.5" stroke-linecap="round" /><path d="M14 22v6M18 19v12M22 23v5M26 21v8" stroke="var(--accent)" stroke-width="2.5" stroke-linecap="round" /></svg>
    <span class="name">SoundBucket</span>
  </div>
  <p class="sub">Sign in to your server</p>

  {#if note && !error}
    <p class="note" role="status">{note}</p>
  {/if}
  {#if error}
    <div class="alert err" role="alert"><Icon name="alert" size={18} /><span>{error}</span></div>
  {/if}

  <form onsubmit={submit}>
    <div class="field first">
      <label for="user">Username</label>
      <input
        id="user"
        class="input"
        class:invalid={!!error}
        type="text"
        autocomplete="username"
        autocapitalize="none"
        spellcheck="false"
        placeholder="Username"
        bind:value={username}
      />
    </div>
    <PasswordField id="pass" label="Password" bind:value={password} invalid={!!error} />
    <button class="btn-primary submit" type="submit" disabled={busy}>
      {busy ? "Signing in..." : "Sign in"}
    </button>
  </form>
  <p class="forgot">Forgot your password? Ask an admin to reset your password.</p>

  <span class="spacer"></span>
  {#if inviteOpen}
    <form class="invite" onsubmit={openInvite}>
      <label for="invite-code">Invite code or link</label>
      <div class="row">
        <input
          id="invite-code"
          class="input mono"
          type="text"
          autocapitalize="none"
          spellcheck="false"
          placeholder="Paste the code or link"
          bind:value={inviteInput}
        />
        <button class="btn-secondary" type="submit" disabled={!inviteCode(inviteInput)}>Go</button>
      </div>
    </form>
  {:else}
    <div class="inviteline">
      <span>Have an invite?</span>
      <button type="button" class="link-accent" onclick={() => (inviteOpen = true)}>
        Accept it here
      </button>
    </div>
  {/if}
  <p class="howto"><a class="link-accent" href="/library/install">How to install the app</a></p>
</main>

<style>
  .screen {
    min-height: 100dvh;
    max-width: 440px;
    margin: 0 auto;
    padding: 72px 24px 24px;
    display: flex;
    flex-direction: column;
  }
  @media (min-width: 700px) {
    .screen {
      min-height: 0;
      margin: 48px auto;
      padding-top: 40px;
      background: var(--surface);
      border-radius: var(--radius-card);
      box-shadow: var(--card-shadow);
    }
  }
  .brand {
    display: flex;
    align-items: center;
    gap: 12px;
  }
  .logo {
    width: 40px;
    height: 40px;
    flex: none;
  }
  .name {
    font-family: var(--font-display);
    font-size: 30px;
    font-weight: 700;
    letter-spacing: -0.02em;
  }
  .sub {
    margin-top: 10px;
    font-size: 14px;
    color: var(--muted);
  }
  .err {
    margin-top: 28px;
  }
  .note {
    margin-top: 28px;
    font-size: 14px;
    color: var(--ok);
  }
  .first {
    margin-top: 28px;
  }
  .submit {
    margin-top: 24px;
  }
  .forgot {
    margin-top: 14px;
    font-size: 13px;
    line-height: 1.5;
    color: var(--muted);
    text-align: center;
  }
  .spacer {
    flex: 1;
    min-height: 24px;
  }
  .inviteline {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 4px;
    font-size: 14px;
    color: var(--muted);
  }
  .inviteline button {
    min-height: 48px;
    padding: 0 4px;
  }
  .invite label {
    display: block;
    font-size: 13px;
    font-weight: 600;
    color: var(--text-2);
    margin-bottom: 6px;
  }
  .row {
    display: flex;
    gap: 8px;
  }
  .row .btn-secondary:disabled {
    opacity: 0.45;
  }
  .howto {
    margin-top: 12px;
    text-align: center;
    font-size: 13px;
  }
  .howto a {
    display: inline-flex;
    align-items: center;
    min-height: 48px;
  }
</style>
