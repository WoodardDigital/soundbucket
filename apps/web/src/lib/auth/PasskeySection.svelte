<script lang="ts">
/**
 * Account & security → Passkeys: the list (rename, remove), "Add a passkey" (confirm it's you, then
 * the browser prompt, then a name) and why passkeys are not offered when they are not. Rows made for
 * another host name (after `SB_PUBLIC_URL` changed) are shown as unusable and can only be removed.
 * Removing or renaming needs no step-up; adding does.
 */
import type {
  PasskeyOptionsResponse,
  PasskeyProof,
  PasskeyView,
  StepUpFields,
} from "@soundbucket/api";
import { onMount } from "svelte";
import { ApiError } from "$lib/api/client";
import { passkeyApi } from "$lib/api/passkeys";
import Icon from "$lib/ui/Icon.svelte";
import Sheet from "$lib/ui/Sheet.svelte";
import PasskeyButton from "./PasskeyButton.svelte";
import PasskeyCreate from "./PasskeyCreate.svelte";
import { passkeyErrorText, passkeySupport } from "./passkeys";
import { session } from "./session.svelte";

const REASON_TEXT: Record<string, string> = {
  public_url_not_https: "They need an https address (SB_PUBLIC_URL).",
  public_url_is_ip: "They need a domain name, not an IP address.",
  off: "Turned off with SB_PASSKEYS.",
  no_public_url: "They need SB_PUBLIC_URL to be set.",
};

const info = $derived(session.me?.passkeys ?? null);
const support = $derived(passkeySupport(info));
const offline = $derived(session.offline);
const totpOn = $derived(session.me?.totpEnabled ?? false);

let list = $state<PasskeyView[] | null>(null);
let max = $state(10);
let listError = $state("");
const atLimit = $derived((list?.length ?? 0) >= max);
const hasUsable = $derived((info?.count ?? 0) > 0 || (list ?? []).some((p) => p.usable));

async function load() {
  try {
    const r = await passkeyApi.list();
    list = r.passkeys;
    max = r.max;
    listError = "";
  } catch (err) {
    listError = passkeyErrorText(err);
  }
}
onMount(() => void load());

/** The count in /api/me drives the step-up dialogs: keep it current. */
async function changed() {
  await load();
  await session.refreshMe();
}

// --- dates --------------------------------------------------------------------------------------
function day(ts: number): string {
  const d = new Date(ts);
  const now = new Date();
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  if (ts >= start) return "today";
  if (ts >= start - 86_400_000) return "yesterday";
  return d.toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
}
function when(p: PasskeyView): string {
  const used = p.lastUsedAt === null ? "Never used" : `Last used ${day(p.lastUsedAt)}`;
  const added = day(p.createdAt);
  return `Added ${added} · ${used}`;
}

// --- rename -------------------------------------------------------------------------------------
let editing = $state<string | null>(null);
let editName = $state("");
let renameError = $state("");
let renaming = $state(false);

function startRename(p: PasskeyView) {
  editing = p.id;
  editName = p.name;
  renameError = "";
}
async function saveRename(e: SubmitEvent) {
  e.preventDefault();
  const id = editing;
  const name = editName.trim();
  if (!id || renaming) return;
  if (!name) {
    renameError = "Give it a name.";
    return;
  }
  renaming = true;
  try {
    const r = await passkeyApi.rename(id, name);
    list = (list ?? []).map((p) => (p.id === id ? r.passkey : p));
    editing = null;
  } catch (err) {
    renameError = passkeyErrorText(err);
  } finally {
    renaming = false;
  }
}

// --- remove -------------------------------------------------------------------------------------
let removing = $state<PasskeyView | null>(null);
let removeBusy = $state(false);
let removeError = $state("");

async function confirmRemove() {
  const p = removing;
  if (!p || removeBusy) return;
  removeBusy = true;
  removeError = "";
  try {
    await passkeyApi.remove(p.id);
    removing = null;
    await changed();
  } catch (err) {
    if (err instanceof ApiError && err.code === "passkey_not_found") {
      removing = null;
      await changed();
    } else {
      removeError = passkeyErrorText(err);
    }
  } finally {
    removeBusy = false;
  }
}

// --- add ----------------------------------------------------------------------------------------
type Step = "confirm" | "create" | "done";
let step = $state<Step | null>(null);
let pw = $state("");
let code = $state("");
let needCode = $state(false);
let addBusy = $state(false);
let addError = $state("");
let options = $state<PasskeyOptionsResponse | null>(null);
let added = $state<PasskeyView | null>(null);
let addedName = $state("");
let addedSaved = $state(false);

function openAdd() {
  step = "confirm";
  pw = "";
  code = "";
  needCode = totpOn;
  addError = "";
  options = null;
  added = null;
}
function closeAdd() {
  step = null;
  pw = "";
  code = "";
  options = null;
}

async function getOptions(proof: StepUpFields) {
  addBusy = true;
  addError = "";
  try {
    options = await passkeyApi.registerOptions(proof);
    pw = "";
    code = "";
    step = "create";
  } catch (err) {
    if (err instanceof ApiError && err.code === "step_up_required") {
      needCode = err.factors?.includes("totp") ?? true;
      addError = needCode
        ? "Enter a code from your authenticator app to continue."
        : "Enter your password to continue.";
    } else if (err instanceof ApiError && err.code === "step_up_failed") {
      addError = "Wrong password or code";
      code = "";
    } else {
      addError = passkeyErrorText(err);
    }
  } finally {
    addBusy = false;
  }
}

function submitConfirm(e: SubmitEvent) {
  e.preventDefault();
  if (addBusy || !pw || (needCode && !code.trim())) return;
  const totp = code.replace(/\s+/g, "");
  void getOptions({ currentPassword: pw, ...(needCode && totp ? { totpCode: totp } : {}) });
}
function confirmWithPasskey(passkey: PasskeyProof) {
  return getOptions({ passkey });
}

function created(p: PasskeyView) {
  added = p;
  addedName = p.name;
  addedSaved = false;
  options = null;
  step = "done";
  void changed();
}
function restart(message: string) {
  options = null;
  step = "confirm";
  addError = message;
}
async function saveAddedName(e: SubmitEvent) {
  e.preventDefault();
  const p = added;
  const name = addedName.trim();
  if (!p || !name || addBusy) return;
  if (name === p.name) {
    closeAdd();
    return;
  }
  addBusy = true;
  addError = "";
  try {
    const r = await passkeyApi.rename(p.id, name);
    added = r.passkey;
    list = (list ?? []).map((x) => (x.id === p.id ? r.passkey : x));
    addedSaved = true;
    closeAdd();
  } catch (err) {
    addError = passkeyErrorText(err);
  } finally {
    addBusy = false;
  }
}
</script>

{#if info}
  <h2 id="passkeys" class="section-title sec big">Passkeys</h2>
  <div class="card" data-testid="passkeys">
    <p class="s">
      Sign in with your fingerprint, face, screen lock, password manager or a security key. Your
      password keeps working.
    </p>

    {#if support !== "ok"}
      <p class="s muted" role="status" data-testid="passkeys-off">
        {#if support === "server_off"}
          Passkeys aren't available on this server.
          {#if session.isAdmin && info.reason}{REASON_TEXT[info.reason] ?? ""}{/if}
        {:else if support === "browser"}
          This browser doesn't support passkeys.
        {:else}
          Passkeys work at {info.origin ?? info.rpId}. Open SoundBucket there to use them.
        {/if}
      </p>
    {/if}

    {#if listError}<p class="alert" role="alert">{listError}</p>{/if}
    {#if list}
      {#if list.length === 0}
        <p class="s none">No passkeys yet.</p>
      {:else}
        <ul class="list" aria-label="Passkeys">
          {#each list as p (p.id)}
            <li class="prow" class:unusable={!p.usable}>
              <span class="pico"><Icon name="key" size={18} /></span>
              {#if editing === p.id}
                <form class="edit" onsubmit={saveRename}>
                  <label class="sr-only" for={`pk-name-${p.id}`}>Passkey name</label>
                  <input id={`pk-name-${p.id}`} class="input" maxlength="64" bind:value={editName} />
                  <button class="act" type="submit" disabled={renaming || offline}>Save</button>
                  <button class="act" type="button" onclick={() => (editing = null)}>Cancel</button>
                  {#if renameError}<p class="alert full" role="alert">{renameError}</p>{/if}
                </form>
              {:else}
                <span class="txt">
                  <span class="name">{p.name}</span>
                  {#if p.usable}
                    <span class="s">{when(p)}</span>
                    {#if p.synced}
                      <span class="pill">Synced</span>
                    {:else if p.deviceType === "single_device"}
                      <span class="pill">This device only</span>
                    {/if}
                  {:else}
                    <span class="s">Made for {p.rpId}. It doesn't work at this address.</span>
                  {/if}
                </span>
                <span class="acts">
                  {#if p.usable}
                    <button
                      class="act"
                      aria-label={`Rename passkey: ${p.name}`}
                      disabled={offline}
                      onclick={() => startRename(p)}>Rename</button>
                  {/if}
                  <button
                    class="act danger"
                    aria-label={`Remove passkey: ${p.name}`}
                    disabled={offline}
                    onclick={() => {
                      removing = p;
                      removeError = "";
                    }}>Remove</button>
                </span>
              {/if}
            </li>
          {/each}
        </ul>
      {/if}
    {/if}

    {#if support === "ok"}
      <button class="btn-primary" disabled={atLimit || offline || !list} onclick={openAdd}>
        Add a passkey
      </button>
      {#if atLimit}<p class="s" role="status">You have {max} passkeys, the most allowed.</p>{/if}
    {/if}
    {#if addedSaved}<p class="ok" role="status">Saved.</p>{/if}
  </div>
{/if}

<Sheet
  open={removing !== null}
  title="Remove passkey"
  onclose={() => (removing = null)}
>
  {#if removing}
    <p class="s intro">
      Remove “{removing.name}”? You won't be able to sign in with it any more. Also delete it from
      your device or password manager.
    </p>
    {#if removeError}<p class="alert gap" role="alert">{removeError}</p>{/if}
    <div class="btns">
      <button type="button" class="btn-secondary" onclick={() => (removing = null)}>Cancel</button>
      <button type="button" class="btn-danger" disabled={removeBusy || offline} onclick={confirmRemove}>
        Remove
      </button>
    </div>
  {/if}
</Sheet>

<Sheet
  open={step !== null}
  title={step === "done" ? "Passkey added" : step === "create" ? "Create a passkey" : "Confirm it's you"}
  onclose={closeAdd}
>
  {#if step === "confirm"}
    <form onsubmit={submitConfirm}>
      {#if hasUsable}
        <div class="pkrow">
          <PasskeyButton onproof={confirmWithPasskey} disabled={addBusy || offline} />
        </div>
      {/if}
      <p class="s intro">
        {needCode
          ? "Enter your password and a current code from your authenticator to continue."
          : "Enter your password to continue."}
      </p>
      <div class="field">
        <label for="pk-pw">Your password</label>
        <input id="pk-pw" class="input" type="password" autocomplete="current-password" bind:value={pw} />
      </div>
      {#if needCode}
        <div class="field">
          <label for="pk-code">Authenticator code</label>
          <input id="pk-code" class="input mono" inputmode="numeric" autocomplete="one-time-code" bind:value={code} />
        </div>
      {/if}
      {#if addError}<p class="alert gap" role="alert">{addError}</p>{/if}
      <div class="btns">
        <button type="button" class="btn-secondary" onclick={closeAdd}>Cancel</button>
        <button type="submit" class="btn-primary" disabled={addBusy || offline || !pw}>Continue</button>
      </div>
    </form>
  {:else if step === "create" && options}
    <PasskeyCreate {options} ondone={created} onrestart={restart} oncancel={closeAdd} />
  {:else if step === "done" && added}
    <form onsubmit={saveAddedName}>
      <p class="ok" role="status">Passkey added.</p>
      <div class="field">
        <label for="pk-added-name">Name</label>
        <input id="pk-added-name" class="input" maxlength="64" bind:value={addedName} />
      </div>
      {#if addError}<p class="alert gap" role="alert">{addError}</p>{/if}
      <div class="btns">
        <button type="submit" class="btn-primary" disabled={addBusy || !addedName.trim()}>Done</button>
      </div>
    </form>
  {/if}
</Sheet>

<style>
  .sec { margin: 20px 16px 8px; }
  .sec.big { margin-top: 32px; }
  .card { margin: 0 16px; background: var(--surface-2); border-radius: 8px; padding: 16px; display: flex; flex-direction: column; gap: 12px; }
  .card .btn-primary { height: 48px; }
  .s { font-size: 12px; color: var(--muted); line-height: 1.5; }
  .muted { color: var(--text-2); }
  .none { margin: 0; font-size: 13px; }
  .ok { font-size: 13px; color: var(--ok); margin: 0; }
  .list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 4px; }
  .prow { display: flex; align-items: center; gap: 12px; padding: 6px 0; }
  .prow.unusable { opacity: 0.6; }
  .pico { width: 40px; height: 40px; flex: none; border-radius: 8px; background: var(--chip); color: var(--text-2); display: flex; align-items: center; justify-content: center; }
  .txt { flex: 1; min-width: 0; display: flex; flex-direction: column; align-items: flex-start; gap: 2px; }
  .name { font-size: 14px; font-weight: 600; overflow-wrap: anywhere; }
  .pill { margin-top: 2px; }
  .acts { display: flex; gap: 4px; flex: none; }
  .act { height: 44px; padding: 0 12px; border-radius: 22px; background: var(--chip); font-size: 13px; font-weight: 700; }
  .act.danger { color: var(--danger-link); }
  .edit { flex: 1; min-width: 0; display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
  .edit .input { flex: 1; min-width: 120px; height: 44px; }
  .full { flex-basis: 100%; margin: 0; }
  .intro { margin-top: 8px; font-size: 13px; }
  .pkrow { margin-top: 8px; }
  .gap { margin-top: 12px; }
  .btns { display: flex; gap: 8px; margin-top: 16px; }
  .btns > :global(button) { flex: 1; height: 48px; }
</style>
