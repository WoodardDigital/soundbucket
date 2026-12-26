<script lang="ts">
import type { OAuthRequestView, PasskeyProof } from "@soundbucket/api";
import { onMount } from "svelte";
import { page } from "$app/state";
import { ApiError, api } from "$lib/api/client";
import { errorMessage } from "$lib/api/messages";
import { isAdminScope } from "$lib/api/shared";
import { nav } from "$lib/auth/next";
import PasskeyButton from "$lib/auth/PasskeyButton.svelte";
import { passkeyErrorText, passkeySupport } from "$lib/auth/passkeys";
import { session } from "$lib/auth/session.svelte";
import { scopeInfo, scopeWarning } from "$lib/connect/scopes";
import Icon from "$lib/ui/Icon.svelte";

type View = "loading" | "ready" | "gone" | "error";

let view = $state<View>("loading");
let loadError = $state("");
let req = $state<OAuthRequestView | null>(null);
let ticked = $state<string[]>([]);
let code = $state("");
let recovery = $state(false);
let busy = $state(false);
let done = $state(false);
let error = $state("");
let needsSetup = $state(false);

const requestId = $derived(page.url.searchParams.get("request") ?? "");
const adminTicked = $derived(ticked.some(isAdminScope));
const needsCode = $derived(!!req?.totpRequiredForAdminScopes && adminTicked);
const codeOk = $derived(
  recovery ? code.trim().length > 0 : /^\d{6}$/.test(code.replace(/\s+/g, "")),
);
const warning = $derived(scopeWarning(ticked));
const offersAdmin = $derived(!!req?.scopes.some(isAdminScope));
const verified = $derived(req?.clientKind === "metadata" && !!req.clientHost);
const canAllow = $derived(!busy && !done && (!needsCode || codeOk));
// A passkey of this account can stand in for the code (the server says when one works here).
const passkeyOk = $derived(
  needsCode && !!req?.passkeyAllowedForAdminScopes && passkeySupport(session.me?.passkeys) === "ok",
);

onMount(async () => {
  if (!requestId) {
    view = "gone";
    return;
  }
  try {
    req = await api.oauthRequest(requestId);
    // Admin scopes are never pre-ticked, even when the app asked for them: the member opts in.
    ticked = [...new Set([...req.requiredScopes, ...req.scopes.filter((s) => !isAdminScope(s))])];
    view = "ready";
  } catch (err) {
    if (err instanceof ApiError && (err.status === 404 || err.status === 410)) {
      view = "gone";
    } else {
      loadError = errorMessage(err);
      view = "error";
    }
  }
});

function toggle(scope: string, on: boolean) {
  if (req?.requiredScopes.includes(scope as never)) return;
  ticked = on ? [...ticked, scope] : ticked.filter((s) => s !== scope);
}

/** The server builds this URL from the client's registered redirect; still only follow web addresses. */
function leave(url: string): boolean {
  try {
    const u = new URL(url);
    if (u.protocol !== "https:" && u.protocol !== "http:") return false;
  } catch {
    return false;
  }
  done = true;
  nav.hard(url);
  return true;
}

async function answer(approve: boolean, passkey?: PasskeyProof) {
  if (!req || busy || done) return;
  if (approve && !passkey && !canAllow) return;
  busy = true;
  error = "";
  needsSetup = false;
  try {
    const body = {
      request: req.id,
      approve,
      scopes: approve ? ticked : [],
      ...(approve && needsCode
        ? passkey
          ? { passkey }
          : recovery
            ? { recoveryCode: code.trim() }
            : { totpCode: code.replace(/\s+/g, "") }
        : {}),
    };
    const r = await api.oauthConsent(body);
    if (!leave(r.redirectUrl)) error = "The server sent an address this app can't open.";
  } catch (err) {
    if (err instanceof ApiError && err.code === "request_not_found") {
      view = "gone";
    } else if (err instanceof ApiError && err.code === "totp_required" && passkeyOk) {
      error = "Confirm with your passkey to give admin access.";
    } else if (err instanceof ApiError && err.code === "totp_required") {
      needsSetup = true;
      error = "Admin access needs two-factor sign-in, and it isn't set up on your account yet.";
    } else if (err instanceof ApiError && err.code === "invalid_code") {
      error = "That code isn't right. Try again.";
      code = "";
    } else if (passkey) {
      error = passkeyErrorText(err);
    } else {
      error = errorMessage(err);
    }
  } finally {
    busy = false;
  }
}

function submit(e: Event) {
  e.preventDefault();
  void answer(true);
}
</script>

<svelte:head><title>Connect an app · SoundBucket</title></svelte:head>

<main class="screen">
  {#if view === "loading"}
    <p class="muted" aria-live="polite">Loading the request...</p>
  {:else if view === "gone"}
    <div class="gone" role="alert">
      <Icon name="alert" size={40} />
      <h1 class="head">This request has expired</h1>
      <p class="lead nomargin">This request has expired. Start again from your app.</p>
    </div>
    <a class="back" href="/">Back to SoundBucket</a>
  {:else if view === "error"}
    <div class="alert err" role="alert"><Icon name="alert" size={18} /><span>{loadError}</span></div>
    <a class="back" href="/">Back to SoundBucket</a>
  {:else if req}
    {#if verified}
      <h1 class="head">
        <span class="ident" data-testid="client-host">{req.clientHost}</span> wants to connect to your SoundBucket
      </h1>
      <p class="selfname" data-testid="client-name">
        Calls itself "{req.clientName}" (the app's own claim, not checked)
      </p>
    {:else}
      <h1 class="head">{req.clientName} wants to connect to your SoundBucket</h1>
      <p class="unverified" data-testid="unverified">
        <Icon name="alert" size={16} /><span>Unverified app (self-registered)</span>
      </p>
    {/if}
    <p class="lead">
      You'll be sent back to <strong class="host">{req.redirectHost}</strong> afterwards. Only allow this
      if you started it.
    </p>
    {#if req.reconnect}
      <p class="note" data-testid="reconnect">
        {req.clientName} is already connected. Approving updates its access.
      </p>
    {/if}

    {#if error}
      <div class="alert err" role="alert">
        <Icon name="alert" size={18} /><span>{error}</span>
      </div>
      {#if needsSetup}
        <a class="link-accent setup" href="/library/account">Set up two-factor in Account &amp; security</a>
      {/if}
    {/if}

    <form onsubmit={submit}>
      <fieldset class="scopes">
        <legend class="label">It will be able to</legend>
        {#each req.scopes as s (s)}
          {@const info = scopeInfo(s)}
          {@const locked = req.requiredScopes.includes(s)}
          <label class="scope" class:locked>
            <input
              type="checkbox"
              checked={ticked.includes(s)}
              disabled={locked || busy}
              onchange={(e) => toggle(s, e.currentTarget.checked)}
            />
            <span class="txt">
              <span class="t">{info.title}</span>
              <span class="s">{info.detail}</span>
            </span>
          </label>
        {/each}
      </fieldset>

      {#if offersAdmin}
        <p class="warn adminwarn" data-testid="admin-warning">
          <Icon name="alert" size={16} /><span>
            Admin access lets the assistant create accounts and invites and change who can see
            what. Text written by other people (podcast descriptions, file tags, even failed
            sign-in names) can try to trick an assistant into misusing it. Only tick these for an
            app you trust, and leave them off if you don't need them.
          </span>
        </p>
      {/if}

      {#if warning}
        <p class="warn" role="note"><Icon name="alert" size={16} /><span>{warning}</span></p>
      {/if}

      {#if needsCode}
        <div class="field totp">
          <label for="consent-code">{recovery ? "Recovery code" : "6-digit code"}</label>
          {#if recovery}
            <input
              id="consent-code"
              class="input mono"
              type="text"
              autocomplete="off"
              autocapitalize="none"
              spellcheck="false"
              placeholder="xxxx-xxxx-xxxx"
              bind:value={code}
            />
          {:else}
            <input
              id="consent-code"
              class="input mono"
              type="text"
              inputmode="numeric"
              autocomplete="one-time-code"
              maxlength="7"
              placeholder="123456"
              bind:value={code}
            />
          {/if}
          <p class="s">
            {recovery
              ? "Each recovery code works once."
              : "From your authenticator app. Needed because you're giving admin access."}
          </p>
          <button
            type="button"
            class="link-accent toggle"
            onclick={() => {
              recovery = !recovery;
              code = "";
              error = "";
            }}
          >
            {recovery ? "Use authenticator code instead" : "Use a recovery code instead"}
          </button>
          {#if passkeyOk}
            <PasskeyButton onproof={(p) => answer(true, p)} disabled={busy || done} />
          {/if}
        </div>
      {/if}

      <div class="btns">
        <button type="button" class="btn-secondary" disabled={busy || done} onclick={() => answer(false)}>
          Cancel
        </button>
        <button type="submit" class="btn-primary" disabled={!canAllow}>
          {done ? "Connecting..." : busy ? "Working..." : "Allow"}
        </button>
      </div>
    </form>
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
  .muted { color: var(--muted); font-size: 14px; }
  .head {
    font-family: var(--font-display);
    font-size: 26px;
    font-weight: 700;
    letter-spacing: -0.02em;
    line-height: 1.2;
    overflow-wrap: anywhere;
  }
  .ident { color: var(--accent); }
  .selfname { margin-top: 6px; font-size: 13px; color: var(--muted); overflow-wrap: anywhere; }
  .unverified {
    margin-top: 8px;
    display: flex;
    gap: 6px;
    align-items: center;
    font-size: 13px;
    font-weight: 600;
    color: var(--danger-text);
  }
  .lead { margin-top: 10px; font-size: 14px; line-height: 1.5; color: var(--text-2); }
  .nomargin { margin: 0; }
  .host { color: var(--text); font-weight: 600; overflow-wrap: anywhere; }
  .note {
    margin-top: 12px;
    padding: 10px 12px;
    border-radius: 8px;
    background: var(--surface-2);
    font-size: 13px;
    line-height: 1.5;
  }
  .err { margin-top: 20px; }
  .setup { display: inline-flex; align-items: center; min-height: 44px; font-size: 14px; }
  .scopes { border: 0; margin: 24px 0 0; padding: 0; min-width: 0; display: flex; flex-direction: column; gap: 4px; }
  .label { font-size: 13px; font-weight: 600; color: var(--text-2); padding: 0; margin-bottom: 6px; }
  .scope {
    display: flex;
    align-items: flex-start;
    gap: 12px;
    padding: 12px;
    min-height: 48px;
    border-radius: 8px;
    background: var(--surface-2);
    cursor: pointer;
  }
  .scope.locked { cursor: default; }
  .scope input { width: 20px; height: 20px; margin-top: 2px; accent-color: var(--accent); flex: none; }
  .txt { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
  .t { font-size: 14px; font-weight: 600; }
  .s { font-size: 12px; color: var(--muted); line-height: 1.5; }
  .warn {
    margin-top: 16px;
    display: flex;
    gap: 8px;
    align-items: flex-start;
    font-size: 13px;
    line-height: 1.5;
    color: var(--danger-text);
  }
  .warn :global(svg) { flex: none; margin-top: 2px; }
  .totp { margin-top: 20px; }
  .toggle { min-height: 44px; font-size: 14px; text-align: left; }
  .btns { display: flex; gap: 8px; margin-top: 24px; }
  .btns > :global(button) { flex: 1; height: 52px; }
  .gone { display: flex; flex-direction: column; gap: 12px; color: var(--danger-text); }
  .gone .head { color: var(--text); }
  .gone .lead { color: var(--text-2); }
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
