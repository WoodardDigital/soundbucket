<script lang="ts">
/**
 * Admin user detail → passkeys: the count, the list on request, and removing one or all of them.
 * Admins can never add a passkey for someone else. Removing does not end sessions ("Revoke
 * sessions" does that), and a password or two-factor reset does not remove passkeys.
 */
import type { PasskeyView } from "@soundbucket/api";
import type { AdminUser } from "$lib/api/client";
import { passkeyApi } from "$lib/api/passkeys";
import { passkeyErrorText } from "$lib/auth/passkeys";
import { shownName } from "./names";

let { user, onchange }: { user: AdminUser; onchange: (count: number) => void } = $props();

const count = $derived(user.passkeyCount ?? 0);
let list = $state<PasskeyView[] | null>(null);
let open = $state(false);
let error = $state("");
let busy = $state(false);
/** A passkey id, "all", or null: what is waiting for "Remove" to be confirmed. */
let confirming = $state<string | null>(null);
let removedAll = $state(false);

// Another user opened: start closed.
let shownFor = "";
$effect(() => {
  if (user.id !== shownFor) {
    shownFor = user.id;
    list = null;
    open = false;
    error = "";
    confirming = null;
    removedAll = false;
  }
});

async function show() {
  open = true;
  error = "";
  try {
    list = (await passkeyApi.adminList(user.id)).passkeys;
  } catch (err) {
    error = passkeyErrorText(err);
  }
}

function day(ts: number | null): string {
  return ts === null
    ? "never"
    : new Date(ts).toLocaleDateString(undefined, {
        day: "numeric",
        month: "short",
        year: "numeric",
      });
}

async function removeOne(p: PasskeyView) {
  if (busy) return;
  busy = true;
  error = "";
  try {
    await passkeyApi.adminRemove(user.id, p.id);
    list = (list ?? []).filter((x) => x.id !== p.id);
    confirming = null;
    onchange(list.length);
  } catch (err) {
    error = passkeyErrorText(err);
  } finally {
    busy = false;
  }
}

async function removeAll() {
  if (busy) return;
  busy = true;
  error = "";
  try {
    await passkeyApi.adminRemoveAll(user.id);
    list = [];
    confirming = null;
    removedAll = true;
    onchange(0);
  } catch (err) {
    error = passkeyErrorText(err);
  } finally {
    busy = false;
  }
}
</script>

<div class="pks" data-testid="admin-passkeys">
  <p class="line">Passkeys: {count}</p>
  {#if count > 0 && !open}
    <button class="pill" onclick={show}>Show passkeys</button>
  {/if}
  {#if open && list}
    {#if list.length > 0}
      <ul class="plist" aria-label={`${shownName(user)}'s passkeys`}>
        {#each list as p (p.id)}
          <li class="prow">
            <span class="grow">
              <span class="pname">{p.name}</span>
              <span class="meta">
                Added {day(p.createdAt)} · Last used {day(p.lastUsedAt)}{p.usable ? "" : ` · made for ${p.rpId}`}
              </span>
            </span>
            {#if confirming === p.id}
              <span class="confirm">
                <button class="rm" disabled={busy} onclick={() => removeOne(p)}>Remove</button>
                <button class="no" onclick={() => (confirming = null)}>Cancel</button>
              </span>
            {:else}
              <button class="rm" aria-label={`Remove passkey ${p.name}`} onclick={() => (confirming = p.id)}>Remove</button>
            {/if}
          </li>
        {/each}
      </ul>
      {#if confirming === "all"}
        <div class="allbox" role="group" aria-label="Confirm removing all passkeys">
          <p class="meta">Remove all of {shownName(user)}'s passkeys? They can still sign in with their password.</p>
          <div class="confirm">
            <button class="pill danger" disabled={busy} onclick={removeAll}>Remove all</button>
            <button class="pill" onclick={() => (confirming = null)}>Cancel</button>
          </div>
        </div>
      {:else}
        <button class="pill danger" onclick={() => (confirming = "all")}>Remove all passkeys</button>
      {/if}
    {/if}
  {/if}
  {#if removedAll}
    <p class="ok" role="status">All of {shownName(user)}'s passkeys are removed. Their sessions stay signed in.</p>
  {/if}
  {#if error}<p class="err" role="alert">{error}</p>{/if}
</div>

<style>
  .pks { display: flex; flex-direction: column; gap: 8px; }
  .line { margin: 0; font-size: 14px; font-weight: 600; }
  .pill { height: 48px; border-radius: 24px; background: var(--chip); font-size: 14px; font-weight: 700; }
  .pill.danger { background: none; border: 1px solid var(--bad); color: var(--danger-link); }
  .plist { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 4px; }
  .prow { display: flex; align-items: center; gap: 8px; min-height: 52px; }
  .grow { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
  .pname { font-size: 14px; font-weight: 600; overflow-wrap: anywhere; }
  .meta { margin: 0; font-size: 12px; line-height: 1.5; color: var(--muted); }
  .confirm { display: flex; gap: 6px; }
  .confirm .pill { flex: 1; }
  .rm, .no { height: 44px; padding: 0 12px; border-radius: 22px; background: var(--chip); font-size: 13px; font-weight: 700; }
  .rm { color: var(--danger-link); }
  .allbox { background: var(--surface-2); border-radius: 8px; padding: 12px; display: flex; flex-direction: column; gap: 8px; }
  .ok { margin: 0; font-size: 12px; color: var(--ok); }
  .err { margin: 0; font-size: 12px; color: var(--danger-text); }
</style>
