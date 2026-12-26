<script lang="ts">
/**
 * Three-step two-factor enrolment: Password -> Authenticator (QR + manual key) -> Recovery codes.
 * Props: onfinish() called after the user ticks "I saved these codes" and presses Continue;
 * restricted (true when the server forces enrolment: shows the "your server requires" banner).
 * Uses api.totpBegin / api.totpConfirm.
 */
import type { PasskeyProof } from "@soundbucket/api";
import { renderSVG } from "uqr";
import { api } from "$lib/api/client";
import { errorMessage } from "$lib/api/messages";
import { passkeyApi } from "$lib/api/passkeys";
import { groupKey } from "$lib/format";
import Icon from "$lib/ui/Icon.svelte";
import PasskeyButton from "./PasskeyButton.svelte";
import PasswordField from "./PasswordField.svelte";
import { passkeyErrorText, passkeySupport } from "./passkeys";
import RecoveryCodes from "./RecoveryCodes.svelte";
import { session } from "./session.svelte";
import TotpBoxes from "./TotpBoxes.svelte";

let {
  onfinish,
  restricted = false,
}: { onfinish: () => void | Promise<void>; restricted?: boolean } = $props();

const TITLES = ["Set up two-factor sign-in", "Add your authenticator", "Save your recovery codes"];
const LABELS = ["Password", "Authenticator", "Recovery"];

let step = $state(1);
let password = $state("");
let secret = $state("");
let qr = $state("");
let codes = $state<string[]>([]);
let error = $state("");
let busy = $state(false);
let keyCopied = $state(false);
let boxes = $state<ReturnType<typeof TotpBoxes>>();

// A restricted session cannot reach the passkey routes, so the passkey is offered only from Account.
const canPasskey = $derived(
  !restricted &&
    passkeySupport(session.me?.passkeys) === "ok" &&
    (session.me?.passkeys?.count ?? 0) > 0,
);

async function begin(e: Event) {
  e.preventDefault();
  if (!password || busy) return;
  await start(null);
}

async function start(passkey: PasskeyProof | null) {
  if (busy) return;
  busy = true;
  error = "";
  try {
    const r = passkey ? await passkeyApi.totpBegin(passkey) : await api.totpBegin(password);
    secret = r.secret;
    qr = renderSVG(r.otpauthUri, { border: 2 });
    password = "";
    step = 2;
  } catch (err) {
    error = passkey ? passkeyErrorText(err) : errorMessage(err, "password");
  } finally {
    busy = false;
  }
}

async function confirm(code: string) {
  if (busy) return;
  busy = true;
  error = "";
  try {
    const r = await api.totpConfirm(code);
    codes = r.recoveryCodes;
    step = 3;
  } catch (err) {
    error = errorMessage(err, "totp");
    boxes?.clear();
  } finally {
    busy = false;
  }
}

async function copyKey() {
  try {
    await navigator.clipboard.writeText(secret);
    keyCopied = true;
    setTimeout(() => (keyCopied = false), 2000);
  } catch {
    // clipboard unavailable
  }
}

async function finish() {
  busy = true;
  try {
    await onfinish();
  } finally {
    busy = false;
  }
}
</script>

<div class="flow">
  <p class="eyebrow">Step {step} of 3</p>
  <h1 class="page-title title">{TITLES[step - 1]}</h1>
  <ol class="steps" aria-label="Enrolment progress">
    {#each LABELS as label, i (label)}
      <li aria-current={i + 1 === step ? "step" : undefined}>
        <span class="bar" class:on={i + 1 <= step}></span>
        <span class="lbl" class:cur={i + 1 === step}>{label}</span>
      </li>
    {/each}
  </ol>

  {#if error}
    <div class="alert err" role="alert"><Icon name="alert" size={18} /><span>{error}</span></div>
  {/if}

  {#if step === 1}
    {#if restricted}
      <div class="banner">
        <Icon name="shield" />
        <p>Your server requires two-factor sign-in for admins</p>
      </div>
    {/if}
    <p class="hint">
      You will add an authenticator app, then save recovery codes. First, confirm it is you.
    </p>
    {#if canPasskey}
      <div class="pkrow"><PasskeyButton onproof={(p) => start(p)} disabled={busy} /></div>
    {/if}
    <form onsubmit={begin}>
      <PasswordField id="curpw" label="Current password" bind:value={password} />
      <div class="footer">
        <button class="btn-primary" type="submit" disabled={!password || busy}>Continue</button>
      </div>
    </form>
  {:else if step === 2}
    <p class="hint">Scan this code with your authenticator app, or type the key in by hand.</p>
    <div class="qr" role="img" aria-label="QR code for your authenticator app">
      {@html qr}
    </div>
    <div class="field">
      <span class="label">Manual key</span>
      <div class="key">
        <span class="mono keytext">{groupKey(secret)}</span>
        <button type="button" class="copy" aria-label="Copy manual key" onclick={copyKey}>
          <Icon name="copy" size={18} />{keyCopied ? "Copied" : "Copy"}
        </button>
      </div>
    </div>
    <div class="field">
      <span class="label" id="otp-label">6-digit code</span>
      <TotpBoxes bind:this={boxes} oncomplete={confirm} disabled={busy} invalid={!!error} />
    </div>
    <div class="footer">
      <button class="btn-secondary back" type="button" onclick={() => ((step = 1), (error = ""))}>
        Back
      </button>
    </div>
  {:else}
    <RecoveryCodes {codes} onfinish={finish} {busy} />
  {/if}
</div>

<style>
  .pkrow { margin-top: 16px; }
  .flow {
    padding: 24px 24px 24px;
  }
  .eyebrow {
    font-size: 12px;
    font-weight: 600;
    letter-spacing: 0.06em;
    text-transform: uppercase;
    color: var(--muted);
  }
  .title {
    margin-top: 6px;
    letter-spacing: -0.01em;
  }
  .steps {
    list-style: none;
    margin: 18px 0 0;
    padding: 0;
    display: flex;
    gap: 8px;
  }
  .steps li {
    flex: 1;
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .bar {
    height: 4px;
    border-radius: 2px;
    background: var(--border);
  }
  .bar.on {
    background: var(--accent);
  }
  .lbl {
    font-size: 12px;
    font-weight: 500;
    color: var(--muted);
  }
  .lbl.cur {
    font-weight: 700;
    color: var(--text);
  }
  .err {
    margin-top: 20px;
  }
  .banner {
    margin-top: 24px;
    display: flex;
    align-items: flex-start;
    gap: 12px;
    padding: 14px;
    border-radius: 12px;
    background: var(--surface);
    border: 1px solid var(--accent);
  }
  .banner :global(.ic) {
    color: var(--accent-text);
  }
  .banner p {
    font-size: 14px;
    line-height: 1.5;
    font-weight: 600;
  }
  .hint {
    margin-top: 14px;
    font-size: 13px;
    line-height: 1.5;
    color: var(--muted);
  }
  .qr {
    width: 176px;
    height: 176px;
    margin: 16px auto 0;
    border-radius: 10px;
    background: var(--qr-bg);
    overflow: hidden;
  }
  .qr :global(svg) {
    display: block;
    width: 100%;
    height: 100%;
  }
  .key {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 0 4px 0 14px;
    min-height: 52px;
    border-radius: 10px;
    background: var(--surface);
    border: 1px solid var(--border);
  }
  .keytext {
    flex: 1;
    font-size: 14px;
    letter-spacing: 0.04em;
    word-break: break-all;
  }
  .copy {
    min-width: 44px;
    height: 44px;
    padding: 0 10px;
    display: flex;
    align-items: center;
    gap: 6px;
    font-size: 13px;
    font-weight: 600;
    color: var(--accent-text);
  }
  .footer {
    margin-top: 24px;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  .back {
    background: transparent;
    border: 1px solid var(--border);
  }
</style>
