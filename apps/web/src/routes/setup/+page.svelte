<script lang="ts">
import { goto } from "$app/navigation";
import { ApiError, api } from "$lib/api/client";
import { errorMessage } from "$lib/api/messages";
import { passkeyApi } from "$lib/api/passkeys";
import LibraryStep from "$lib/auth/LibraryStep.svelte";
import PasskeyOffer from "$lib/auth/PasskeyOffer.svelte";
import PasswordField from "$lib/auth/PasswordField.svelte";
import { browserHasPasskeys, passkeySupport } from "$lib/auth/passkeys";
import { session } from "$lib/auth/session.svelte";
import { passwordStrength } from "$lib/format";
import Icon from "$lib/ui/Icon.svelte";

const TITLES = ["Enter your setup token", "Create the admin account", "Create your first library"];
const LABELS = ["Token", "Admin", "Library"];

let step = $state(1);
let token = $state("");
let username = $state("");
let password = $state("");
let confirm = $state("");
let busy = $state(false);
let error = $state("");
/** After the admin account: the one-time "Add a passkey" screen, before the library step. */
let offer = $state(false);

const strength = $derived(passwordStrength(password));
const mismatch = $derived(confirm.length > 0 && confirm !== password);

const canNext = $derived(
  step === 1
    ? token.trim().length > 0
    : step === 2
      ? username.trim().length > 0 && password.length >= 12 && confirm === password
      : false,
);

async function next() {
  if (busy || !canNext) return;
  error = "";
  if (step === 1) {
    step = 2;
  } else if (step === 2) {
    busy = true;
    try {
      const r = await api.setup({
        token: token.trim(),
        username: username.trim(),
        password,
      });
      if (r.mfaSetupRequired) {
        // The server restricts this session to two-factor enrolment, so it would refuse the library
        // step. Enrol first; /setup/library follows (see the Enrol page).
        await session.refresh();
        await goto("/enrol");
        return;
      }
      // Offer a passkey when this server and browser can use one; never blocks setup.
      const v = browserHasPasskeys() ? await passkeyApi.version().catch(() => null) : null;
      if (passkeySupport(v?.passkeys) === "ok") offer = true;
      else password = confirm = "";
      step = 3;
    } catch (err) {
      error = errorMessage(err, "setup");
      if (err instanceof ApiError && err.code === "invalid_setup_token") step = 1;
    } finally {
      busy = false;
    }
  }
}

function back() {
  error = "";
  if (step === 2) step = 1;
}
</script>

<svelte:head><title>First-run setup</title></svelte:head>

{#snippet head()}
  <p class="eyebrow">First-run setup</p>
  <h1 class="page-title title">{TITLES[step - 1]}</h1>
  <ol class="steps" aria-label="Setup progress">
    {#each LABELS as label, i (label)}
      <li aria-current={i + 1 === step ? "step" : undefined}>
        <span class="bar" class:on={i + 1 <= step}></span>
        <span class="lbl" class:cur={i + 1 === step}>{label}</span>
      </li>
    {/each}
  </ol>
{/snippet}

<main class="screen">
  {#if step === 3 && offer}
    <div class="scroll body">
      <PasskeyOffer
        {password}
        ondone={() => {
          password = confirm = "";
          offer = false;
        }} />
    </div>
  {:else if step === 3}
    <!-- Only reached when enrolment is not forced (SB_REQUIRE_TOTP=none, or the user is not an admin). -->
    <LibraryStep header={head} oncreated={() => goto("/")} />
  {:else}
  <div class="scroll body">
    {@render head()}

    {#if error}
      <div class="alert err" role="alert"><Icon name="alert" size={18} /><span>{error}</span></div>
    {/if}

    <form id="setup-form" onsubmit={(e) => (e.preventDefault(), next())}>
      {#if step === 1}
        <div class="field top">
          <label for="token">Setup token</label>
          <input
            id="token"
            class="input mono"
            type="text"
            autocomplete="off"
            autocapitalize="none"
            spellcheck="false"
            placeholder="Paste the token"
            bind:value={token}
          />
          <p class="help">
            The server prints a one-time setup token in its logs when it first starts. Find it with:
          </p>
          <div class="code mono">
            <div>docker compose logs soundbucket</div>
            <div class="alt">kubectl logs deploy/soundbucket</div>
          </div>
        </div>
      {:else if step === 2}
        <div class="field top">
          <label for="admin">Admin username</label>
          <input
            id="admin"
            class="input"
            type="text"
            autocomplete="username"
            autocapitalize="none"
            spellcheck="false"
            placeholder="admin"
            bind:value={username}
          />
        </div>
        <PasswordField
          id="pw1"
          label="Password"
          autocomplete="new-password"
          bind:value={password}
          describedby="pw-strength"
        />
        <div class="meter" aria-hidden="true">
          {#each [1, 2, 3, 4] as n (n)}
            <span class:on={strength.score >= n}></span>
          {/each}
        </div>
        <p class="help" id="pw-strength" aria-live="polite">
          {strength.label ? `Strength: ${strength.label.toLowerCase()}. ` : ""}Use at least 12
          characters. A few random words works well.
        </p>
        <div class="field">
          <label for="pw2">Confirm password</label>
          <input
            id="pw2"
            class="input"
            class:invalid={mismatch}
            type="password"
            autocomplete="new-password"
            placeholder="Confirm password"
            aria-describedby={mismatch ? "pw-mismatch" : undefined}
            bind:value={confirm}
          />
          {#if mismatch}
            <p class="help bad" id="pw-mismatch">Passwords do not match.</p>
          {/if}
        </div>
      {/if}
    </form>
  </div>

  <div class="bar-bottom">
    {#if step > 1}
      <button type="button" class="back" onclick={back} disabled={busy}>Back</button>
    {/if}
    <button class="btn-primary" type="submit" form="setup-form" disabled={!canNext || busy}>
      {busy ? "Creating account..." : "Next"}
    </button>
  </div>
  {/if}
</main>

<style>
  .screen {
    min-height: 100dvh;
    max-width: 440px;
    margin: 0 auto;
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
  .body {
    flex: 1;
    padding: 24px 24px 16px;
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
  .top {
    margin-top: 28px;
  }
  .help {
    margin-top: 8px;
    font-size: 12px;
    line-height: 1.5;
    color: var(--muted);
  }
  .help.bad {
    color: var(--danger-text);
  }
  #token + .help {
    font-size: 13px;
    margin-top: 10px;
  }
  .code {
    margin-top: 10px;
    padding: 12px 14px;
    border-radius: 10px;
    background: var(--surface);
    border: 1px solid var(--border);
    font-size: 13px;
    line-height: 1.7;
    color: var(--text-2);
    overflow-x: auto;
  }
  .alt {
    color: var(--muted);
  }
  .meter {
    display: flex;
    gap: 4px;
    margin-top: 10px;
  }
  .meter span {
    flex: 1;
    height: 4px;
    border-radius: 2px;
    background: var(--border);
  }
  .meter span.on {
    background: var(--accent);
  }
  .bar-bottom {
    padding: 12px 24px 24px;
    display: flex;
    gap: 12px;
    border-top: 1px solid var(--border);
  }
  .back {
    height: 52px;
    padding: 0 20px;
    border-radius: 12px;
    border: 1px solid var(--border);
    font-size: 16px;
    font-weight: 600;
  }
</style>
