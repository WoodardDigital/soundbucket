<script lang="ts">
import type { AuthenticationResponseJSON } from "@soundbucket/api";
import { onMount, tick } from "svelte";
import { goto } from "$app/navigation";
import { page } from "$app/state";
import { ApiError, api } from "$lib/api/client";
import { errorMessage } from "$lib/api/messages";
import { passkeyApi } from "$lib/api/passkeys";
import { inviteCode } from "$lib/auth/invite";
import { nav, nextFromLocation, withNext } from "$lib/auth/next";
import PasswordField from "$lib/auth/PasswordField.svelte";
import {
  browserHasPasskeys,
  loadWebAuthn,
  type Prepared,
  passkeySupport,
  passkeyText,
} from "$lib/auth/passkeys";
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

/** Signed in (password or passkey): carry on where the person was going. */
async function signedIn(mfaSetupRequired: boolean | undefined) {
  // A connection that sent the browser here (`/oauth/authorize`): carry on there afterwards.
  const next = nextFromLocation();
  await session.refresh();
  if (mfaSetupRequired) await goto(withNext("/enrol", next));
  else if (next) nav.hard(next);
  else await goto("/");
}

async function submit(e: Event) {
  e.preventDefault();
  if (busy || !username || !password) return;
  stopPasskey(); // only one WebAuthn request (or sign-in) at a time
  busy = true;
  error = "";
  try {
    const r = await api.login(username.trim(), password);
    if ("mfa" in r) {
      session.challenge = r.mfa.challenge;
      await goto(withNext("/login/totp", nextFromLocation()));
      return;
    }
    await signedIn(r.session.mfaSetupRequired);
  } catch (err) {
    error = errorMessage(err, "login");
    void armPasskey();
  } finally {
    busy = false;
  }
}

// --- passkeys ----------------------------------------------------------------------------------
// Shown only when the server offers them here and the browser can use them. Options are fetched
// ahead (Safari wants the prompt to start inside the tap) and replaced after every attempt and every
// 4 minutes while the page is visible (a ceremony lives 5). Where the browser supports it, a
// conditional request puts saved passkeys in the username field's autofill; the button or a password
// sign-in aborts it first.
const REARM_MS = 4 * 60_000;
let pkShown = $state(false);
let pkBusy = $state(false);
let autofill = $state(false);
let conditionalOk = false;
let prepared: Promise<Prepared> | null = null;
let preparedAt = 0;
let pending: AbortController | null = null;
let rearmTimer: ReturnType<typeof setTimeout> | undefined;
let alive = true;
const offline = $derived(session.offline);

function prepare(): Promise<Prepared> {
  const p = Promise.all([loadWebAuthn(), passkeyApi.loginOptions()]).then(([w, o]) => ({
    w,
    ceremony: o.ceremony,
    publicKey: o.publicKey,
  }));
  p.catch(() => undefined);
  return p;
}

/** Abort the pending autofill request and the re-arm timer. */
function stopPasskey() {
  const c = pending;
  pending = null;
  c?.abort();
  clearTimeout(rearmTimer);
}

/** New options and, where supported, a new conditional (autofill) request. */
async function armPasskey() {
  if (!alive || !pkShown || document.visibilityState === "hidden") return;
  stopPasskey();
  const p = prepare();
  prepared = p;
  preparedAt = Date.now();
  rearmTimer = setTimeout(() => void armPasskey(), REARM_MS);
  if (!conditionalOk) return;
  let ready: Prepared;
  try {
    ready = await p;
  } catch {
    return; // the button fetches again when tapped
  }
  await tick(); // the `webauthn` autocomplete token must be on the field first
  if (prepared !== p || !alive || busy || pkBusy) return;
  const ctrl = new AbortController();
  pending = ctrl;
  let response: AuthenticationResponseJSON;
  try {
    response = await ready.w.getPasskey(ready.publicKey, {
      signal: ctrl.signal,
      conditional: true,
    });
  } catch (err) {
    if (ctrl.signal.aborted || pending !== ctrl) return;
    pending = null;
    const t = passkeyText(err);
    if (t) error = t;
    // Not at once: a browser that refuses conditional requests would loop. The server never saw
    // these options, so the button can still use them; the timer re-arms the autofill.
    return;
  }
  if (pending !== ctrl) return;
  pending = null;
  prepared = null;
  await verifyPasskey(ready.ceremony, response);
}

async function verifyPasskey(ceremony: string, response: AuthenticationResponseJSON) {
  busy = true;
  error = "";
  try {
    const s = await passkeyApi.loginVerify(ceremony, response);
    await signedIn(s.mfaSetupRequired);
  } catch (err) {
    failPasskey(err);
  } finally {
    busy = false;
  }
}

function failPasskey(err: unknown) {
  if (err instanceof ApiError && err.code === "passkeys_unavailable") {
    pkShown = false;
    autofill = false;
    stopPasskey();
  }
  const t = passkeyText(err);
  if (t) error = t;
  void armPasskey(); // the ceremony may be spent: always start again with new options
}

async function passkeyTap() {
  if (busy || pkBusy || offline) return;
  stopPasskey();
  const p = prepared && Date.now() - preparedAt < REARM_MS ? prepared : prepare();
  prepared = null;
  pkBusy = true;
  error = "";
  try {
    const ready = await p;
    const response = await ready.w.getPasskey(ready.publicKey);
    await verifyPasskey(ready.ceremony, response);
  } catch (err) {
    failPasskey(err);
  } finally {
    pkBusy = false;
  }
}

function onVisibility() {
  if (document.visibilityState === "hidden") stopPasskey();
  else void armPasskey();
}

onMount(() => {
  if (browserHasPasskeys()) {
    // Never blocks the form: the button appears when the server says passkeys work here.
    void (async () => {
      try {
        const v = await passkeyApi.version();
        if (!alive || passkeySupport(v.passkeys) !== "ok") return;
        const w = await loadWebAuthn();
        conditionalOk = await w.conditionalAvailable();
        if (!alive) return;
        pkShown = true;
        autofill = conditionalOk;
        void armPasskey(); // options are on their way before the button can be tapped
      } catch {
        // no button: password sign-in is always there
      }
    })();
  }
  document.addEventListener("visibilitychange", onVisibility);
  return () => {
    alive = false;
    stopPasskey();
    document.removeEventListener("visibilitychange", onVisibility);
  };
});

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
        autocomplete={autofill ? "username webauthn" : "username"}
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
  {#if pkShown}
    <p class="or" aria-hidden="true"><span>or</span></p>
    <button
      class="btn-secondary passkey"
      type="button"
      disabled={busy || pkBusy || offline}
      onclick={passkeyTap}>
      <Icon name="key" size={18} /><span>Sign in with a passkey</span>
    </button>
  {/if}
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
  .or {
    display: flex;
    align-items: center;
    gap: 12px;
    margin-top: 14px;
    font-size: 12px;
    color: var(--muted);
  }
  .or::before,
  .or::after {
    content: "";
    flex: 1;
    height: 1px;
    background: var(--border);
  }
  .passkey {
    margin-top: 14px;
    width: 100%;
    height: 48px;
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 8px;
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
