<script lang="ts">
import type { PasskeyProof } from "@soundbucket/api";
import { onMount } from "svelte";
import { goto } from "$app/navigation";
import { ApiError, api, type SessionInfo } from "$lib/api/client";
import { errorMessage } from "$lib/api/messages";
import { passkeyApi } from "$lib/api/passkeys";
import PasskeyButton from "$lib/auth/PasskeyButton.svelte";
import PasskeySection from "$lib/auth/PasskeySection.svelte";
import PasskeysLeft from "$lib/auth/PasskeysLeft.svelte";
import {
  PreparedCeremony,
  passkeyErrorText,
  passkeySupport,
  passkeysLeft,
  passkeyText,
  proofFrom,
} from "$lib/auth/passkeys";
import RecoveryCodes from "$lib/auth/RecoveryCodes.svelte";
import { session } from "$lib/auth/session.svelte";
import ConnectedApps from "$lib/connect/ConnectedApps.svelte";
import { timeAgo } from "$lib/format";
import { musicAutoplay } from "$lib/music/autoplay-pref";
import SkipSettings from "$lib/podcasts/SkipSettings.svelte";
import { choiceFromPrefs, type SchemeChoice, type ThemeName, theme } from "$lib/theme.svelte";
import Icon from "$lib/ui/Icon.svelte";
import QuotaBar from "$lib/ui/QuotaBar.svelte";
import Sheet from "$lib/ui/Sheet.svelte";
import { toast } from "$lib/ui/toast.svelte";
import { compactBytes } from "$lib/upload/format";
import NewLibrarySheet from "$lib/upload/NewLibrarySheet.svelte";

// Default views (saved per account, followed by every device)
type PrefKey = "homeFilter" | "booksLibrary" | "musicLibrary" | "musicView";
async function savePref(key: PrefKey, raw: string, el: HTMLSelectElement): Promise<void> {
  const value = key === "booksLibrary" || key === "musicLibrary" ? (raw === "" ? null : raw) : raw;
  try {
    const res = await api.updatePreferences({ [key]: value });
    await session.applyPreferences(res.preferences);
    toast.show("Saved.");
  } catch (err) {
    const fallback = key === "homeFilter" ? "all" : key === "musicView" ? "overview" : "";
    el.value = (session.prefs[key] as string | null | undefined) ?? fallback;
    toast.show(errorMessage(err));
  }
}
const prefs = $derived(session.prefs);

// Playback: autoplay similar music (on unless turned off). Goes back when the save fails.
async function saveAutoplay(el: HTMLInputElement): Promise<void> {
  const on = el.checked;
  try {
    const res = await api.updatePreferences({ musicAutoplay: on });
    await session.applyPreferences(res.preferences);
    toast.show("Saved.");
  } catch (err) {
    el.checked = musicAutoplay(session.prefs);
    toast.show(errorMessage(err));
  }
}

// Libraries shown: a switch per reachable library. Hiding only affects this account. The whole list
// is sent each time; the switch goes back when the save fails.
const reachable = $derived(
  [...(session.me?.libraries ?? []), ...(session.me?.hiddenLibraries ?? [])].sort((a, b) =>
    a.name.localeCompare(b.name),
  ),
);
// Saves are one at a time (the switches are disabled while one is in flight). `shownOverride` holds the
// optimistic hidden set during a save, so the list sent is always built from the latest choice.
let shownOverride = $state<Set<string> | null>(null);
const hiddenIds = $derived(
  shownOverride ?? new Set((session.me?.hiddenLibraries ?? []).map((l) => l.id)),
);
async function saveShown(id: string, el: HTMLInputElement): Promise<void> {
  if (shownOverride) {
    el.checked = !hiddenIds.has(id);
    return;
  }
  const next = new Set(hiddenIds);
  if (el.checked) next.delete(id);
  else next.add(id);
  shownOverride = next;
  try {
    const res = await api.updatePreferences({ hiddenLibraries: [...next] });
    await session.applyPreferences(res.preferences);
    toast.show("Saved.");
  } catch (err) {
    el.checked = !next.has(id);
    shownOverride = null;
    toast.show(errorMessage(err));
    return;
  }
  shownOverride = null;
  // Refresh the rest of /api/me (quota, flags); the saved list is already applied if this fails.
  await session.refreshMe();
}

// Theme (saved per account, followed by every device). Applies at once; goes back if the save fails.
const SCHEMES: { value: SchemeChoice; label: string }[] = [
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
  { value: "system", label: "Match device" },
];
async function saveLook(
  next: { theme: ThemeName } | { scheme: SchemeChoice },
  patch: { theme: ThemeName } | { classicScheme: SchemeChoice },
): Promise<void> {
  theme.adopt({ theme: theme.theme, scheme: theme.scheme, ...next });
  try {
    const res = await api.updatePreferences(patch);
    await session.applyPreferences(res.preferences);
    toast.show("Saved.");
  } catch (err) {
    theme.adopt(choiceFromPrefs(session.prefs));
    toast.show(errorMessage(err));
  }
}
function pickLook(look: ThemeName): void {
  void saveLook({ theme: look }, { theme: look });
}
function pickScheme(scheme: SchemeChoice): void {
  void saveLook({ scheme }, { classicScheme: scheme });
}

// A passkey can stand in for the password (and code) of the actions below.
const canPasskey = $derived(
  passkeySupport(session.me?.passkeys) === "ok" && (session.me?.passkeys?.count ?? 0) > 0,
);

// Change password
let curPw = $state("");
let newPw = $state("");
let newPw2 = $state("");
let pwBusy = $state(false);
let pwError = $state<string | null>(null);
let pwSaved = $state(false);
let pwLeft = $state<number | null>(null);
// "Use a passkey instead" of the current password (for someone who forgot it).
let pwPasskey = $state(false);
const pwCeremony = new PreparedCeremony(() => passkeyApi.stepUpOptions());

function usePasskeyForPassword() {
  pwPasskey = true;
  curPw = "";
  pwError = null;
  pwCeremony.arm();
}

async function savePassword(e: SubmitEvent) {
  e.preventDefault();
  pwSaved = false;
  pwError = null;
  if (newPw !== newPw2) {
    pwError = "The new passwords don't match.";
    return;
  }
  pwBusy = true;
  try {
    let res: unknown;
    if (pwPasskey) {
      // The prompt starts inside this submit (a tap), with options fetched ahead.
      let proof: PasskeyProof;
      try {
        proof = await proofFrom(pwCeremony);
      } catch (err) {
        pwError = passkeyText(err);
        pwCeremony.arm();
        return;
      }
      try {
        res = await passkeyApi.changePassword(newPw, proof);
      } finally {
        pwCeremony.arm();
      }
    } else {
      res = await api.changePassword(curPw, newPw);
    }
    curPw = newPw = newPw2 = "";
    pwSaved = true;
    pwLeft = passkeysLeft(res, session.me?.passkeys);
    void loadSessions();
  } catch (err) {
    pwError = pwPasskey ? passkeyErrorText(err) : errorMessage(err, "password");
  } finally {
    pwBusy = false;
  }
}

// Two-factor
const totpOn = $derived(session.me?.totpEnabled ?? false);
let sheet = $state<"regen" | "disable" | null>(null);
let sheetPw = $state("");
let sheetCode = $state("");
let sheetBusy = $state(false);
let sheetError = $state<string | null>(null);
// regenerating codes needs an authenticator code when two-factor is on
let needCode = $state(false);
let codes = $state<string[] | null>(null);
let required = $state(false);
let disabledNote = $state(false);
let disabledLeft = $state<number | null>(null);

function openSheet(kind: "regen" | "disable") {
  sheet = kind;
  sheetPw = "";
  sheetCode = "";
  sheetError = null;
  codes = null;
  needCode = false;
}
function closeSheet() {
  sheet = null;
  codes = null;
  sheetPw = "";
  sheetCode = "";
}

/** Regenerate codes or turn two-factor off, with the password (+ code) or a passkey proof. */
async function runSheet(passkey: PasskeyProof | null) {
  sheetError = null;
  sheetBusy = true;
  try {
    if (sheet === "regen") {
      const res = passkey
        ? await passkeyApi.recoveryCodes(passkey)
        : await api.recoveryCodes(sheetPw, sheetCode.replace(/\s+/g, "") || undefined);
      codes = res.recoveryCodes;
      sheetPw = "";
      sheetCode = "";
    } else {
      const res = passkey
        ? await passkeyApi.totpDisable(passkey)
        : await api.totpDisable(sheetPw, sheetCode.replace(/\s+/g, ""));
      const left = passkeysLeft(res, session.me?.passkeys);
      closeSheet();
      disabledNote = true;
      await session.refresh();
      disabledLeft = passkeysLeft(res, session.me?.passkeys) ?? left;
    }
  } catch (err) {
    if (err instanceof ApiError && err.code === "totp_required") {
      required = true;
      closeSheet();
    } else if (!passkey && err instanceof ApiError && err.code === "step_up_required") {
      // the server wants an authenticator code and none was sent
      needCode = true;
      sheetError = "Enter a code from your authenticator app to continue.";
    } else {
      sheetError = passkey ? passkeyErrorText(err) : errorMessage(err, "totp");
    }
  } finally {
    sheetBusy = false;
  }
}

function submitSheet(e: SubmitEvent) {
  e.preventDefault();
  void runSheet(null);
}

// Sessions
let sessions = $state<SessionInfo[] | null>(null);
let sessionsError = $state<string | null>(null);
let revoking = $state<string | null>(null);
let revokedLeft = $state<number | null>(null);

async function loadSessions() {
  try {
    sessions = (await api.sessions()).sessions;
    sessionsError = null;
  } catch (err) {
    sessionsError = errorMessage(err);
  }
}
async function revoke(id: string) {
  revoking = id;
  try {
    const res = await api.revokeSession(id);
    revokedLeft = passkeysLeft(res, session.me?.passkeys);
    await loadSessions();
  } catch (err) {
    sessionsError = errorMessage(err);
  } finally {
    revoking = null;
  }
}
function sessionName(s: SessionInfo): string {
  return s.deviceName || s.userAgent || (s.kind === "device" ? "Device" : "Web browser");
}
const others = $derived((sessions ?? []).filter((s) => !s.current));

// Libraries and storage (phase 5). Hidden for a plain listener: no allowance and nothing used.
const quota = $derived(session.me?.quota ?? null);
const showStorage = $derived(
  !!quota &&
    (quota.unlimited ||
      (quota.maxLibraries ?? 0) > 0 ||
      (quota.maxStorageBytes ?? 0) > 0 ||
      quota.usedBytes > 0 ||
      quota.ownedLibraries > 0),
);
const over = $derived(
  !!quota && !quota.unlimited && quota.usedBytes > (quota.maxStorageBytes ?? 0),
);
const CREATE_REASON: Record<string, string> = {
  limit_reached: "You've created all the libraries you're allowed.",
  no_allowance: "You can't create libraries yet. Ask an admin.",
  read_only: "Turned off: this server's storage is read-only.",
  not_configured: "Creating libraries isn't set up on this server.",
  disabled: "Uploads have been turned off by an admin.",
};
const createReason = $derived.by(() => {
  const r = session.me?.uploads?.createUnavailableReason;
  return r ? (CREATE_REASON[r] ?? null) : null;
});
let newLib = $state(false);

onMount(() => {
  void loadSessions();
});
</script>

<svelte:head><title>Account &amp; security · SoundBucket</title></svelte:head>

<div class="page">
<div class="top">
  <a href="/library" class="back" aria-label="Back to Library"><Icon name="back" /></a>
  <h1>Account &amp; security</h1>
</div>

<h2 class="section-title sec">Theme</h2>
<div class="card" data-testid="theme-card">
  <p class="s">Saved to your account, so every device you sign in on uses it.</p>
  <fieldset class="looks" disabled={session.offline}>
    <legend class="sr-only">Theme</legend>
    <label class="look" class:on={theme.theme === "modern"}>
      <input type="radio" name="look" value="modern" checked={theme.theme === "modern"}
        onchange={() => pickLook("modern")} />
      <span class="thumb modern" data-theme="modern" aria-hidden="true">
        <span class="t-grid"><i></i><i></i><i></i><i></i><i></i><i></i></span>
        <span class="t-bar"></span>
        <span class="t-tabs"><b></b><b></b><b></b><b></b></span>
      </span>
      <span class="look-name">Modern theme</span>
      <span class="s">Dark, bottom tabs, built for phones.</span>
    </label>
    <label class="look" class:on={theme.theme === "classic"}>
      <input type="radio" name="look" value="classic" checked={theme.theme === "classic"}
        onchange={() => pickLook("classic")} />
      <span class="thumb classic" data-theme="classic" data-scheme="light" aria-hidden="true">
        <span class="g-top"></span>
        <span class="g-body"><span class="g-nav"></span><span class="g-cards"><i></i><i></i></span></span>
        <span class="g-player"></span>
      </span>
      <span class="look-name">Classic theme</span>
      <span class="s">Side menu, card grids, player bar. Light or dark.</span>
    </label>
  </fieldset>
  {#if theme.theme === "classic"}
    <fieldset class="schemes" disabled={session.offline}>
      <legend>Classic: light or dark</legend>
      <div class="seg">
        {#each SCHEMES as s (s.value)}
          <label class:on={theme.scheme === s.value}>
            <input type="radio" name="scheme" value={s.value} checked={theme.scheme === s.value}
              onchange={() => pickScheme(s.value)} />{s.label}
          </label>
        {/each}
      </div>
    </fieldset>
  {/if}
  <p class="s">Same libraries, playlists and progress in both. Only the look and the navigation change.</p>
</div>

<h2 class="section-title sec">Default views</h2>
<div class="card" data-testid="default-views">
  <p class="s">What each screen opens on, on every device you sign in to.</p>
  <div class="field"><label for="pf-home">Home opens on</label>
    <select id="pf-home" class="input" disabled={session.offline}
      value={prefs.homeFilter ?? "all"}
      onchange={(e) => savePref("homeFilter", e.currentTarget.value, e.currentTarget)}>
      <option value="all">All</option>
      {#if session.bookLibraries.length > 0}<option value="books">Books</option>{/if}
      {#if session.musicLibraries.length > 0}<option value="music">Music</option>{/if}
      {#if session.podcastLibraries.length > 0}<option value="podcasts">Podcasts</option>{/if}
    </select></div>
  {#if session.bookLibraries.length > 1}
    <div class="field"><label for="pf-books">Books library</label>
      <select id="pf-books" class="input" disabled={session.offline}
        value={session.defaultLibrary("book") ?? ""}
        onchange={(e) => savePref("booksLibrary", e.currentTarget.value, e.currentTarget)}>
        <option value="">All libraries</option>
        {#each session.bookLibraries as l (l.id)}<option value={l.id}>{l.name}</option>{/each}
      </select></div>
  {/if}
  {#if session.musicLibraries.length > 0}
    {#if session.musicLibraries.length > 1}
      <div class="field"><label for="pf-music">Music library</label>
        <select id="pf-music" class="input" disabled={session.offline}
          value={session.defaultLibrary("music") ?? ""}
          onchange={(e) => savePref("musicLibrary", e.currentTarget.value, e.currentTarget)}>
          <option value="">All libraries</option>
          {#each session.musicLibraries as l (l.id)}<option value={l.id}>{l.name}</option>{/each}
        </select></div>
    {/if}
    <div class="field"><label for="pf-view">Music opens on</label>
      <select id="pf-view" class="input" disabled={session.offline}
        value={prefs.musicView ?? "overview"}
        onchange={(e) => savePref("musicView", e.currentTarget.value, e.currentTarget)}>
        <option value="overview">Overview</option>
        <option value="playlists">Playlists</option>
        <option value="artists">Artists</option>
        <option value="genres">Genres</option>
        <option value="songs">Songs</option>
      </select></div>
  {/if}
</div>

{#if reachable.length > 0}
  <h2 class="section-title sec">Libraries shown</h2>
  <div class="card" data-testid="libraries-shown">
    <p class="s">Hiding a library only affects this account. It does not change who has access.</p>
    {#each reachable as l (l.id)}
      <label class="check">
        <input type="checkbox" role="switch" disabled={session.offline || shownOverride !== null}
          checked={!hiddenIds.has(l.id)}
          onchange={(e) => saveShown(l.id, e.currentTarget)} />
        {l.name}
      </label>
    {/each}
  </div>
{/if}

{#if session.musicLibraries.length > 0}
  <h2 class="section-title sec">Playback</h2>
  <div class="card" data-testid="playback">
    <label class="check">
      <input type="checkbox" disabled={session.offline}
        checked={musicAutoplay(session.prefs)}
        onchange={(e) => saveAutoplay(e.currentTarget)} />
      Autoplay similar music when an album or playlist ends
    </label>
  </div>
{/if}

{#if session.podcastLibraries.length > 0}
  <h2 class="section-title sec">Skipping</h2>
  <div class="card" data-testid="skipping">
    <p class="skiphelp">What to do with sponsor and promo segments in podcast episodes. A show can override this on its own page.</p>
    <SkipSettings />
  </div>
{/if}

<h2 class="section-title sec big">Change password</h2>
<form class="form" onsubmit={savePassword}>
  {#if pwPasskey}
    <p class="s pknote" role="status">You'll confirm with your passkey when you update the password.</p>
    <button type="button" class="link-accent pklink" onclick={() => (pwPasskey = false)}>Use your current password instead</button>
  {:else}
    <div class="field"><label for="pw-cur">Current password</label>
      <input id="pw-cur" class="input" type="password" autocomplete="current-password" bind:value={curPw} required /></div>
    {#if canPasskey}
      <button type="button" class="link-accent pklink" onclick={usePasskeyForPassword}>Use a passkey instead</button>
    {/if}
  {/if}
  <div class="field"><label for="pw-new">New password</label>
    <input id="pw-new" class="input" type="password" autocomplete="new-password" bind:value={newPw} required /></div>
  <div class="field"><label for="pw-new2">Confirm new password</label>
    <input id="pw-new2" class="input" type="password" autocomplete="new-password" bind:value={newPw2} required /></div>
  <button class="btn-primary" type="submit" disabled={pwBusy}>Update password</button>
  {#if pwError}<p class="alert" role="alert">{pwError}</p>{/if}
  {#if pwSaved}
    <p class="ok" role="status">Password updated. Your other devices and connected apps have been signed out.</p>
    <PasskeysLeft count={pwLeft} />
  {/if}
</form>

<PasskeySection />

<h2 class="section-title sec big">Two-factor authentication</h2>
<div class="card">
  <div class="tfhead">
    <span class="ico" class:on={totpOn}><Icon name="shield-check" /></span>
    <span class="txt">
      <span class="t">{totpOn ? "Two-factor is on" : "Two-factor is off"}</span>
      <span class="s">
        {totpOn
          ? "Sign-in asks for a code from your authenticator app."
          : "Add a code from an authenticator app to protect your account."}
      </span>
    </span>
  </div>
  {#if totpOn}
    <button class="btn-secondary" onclick={() => openSheet("regen")}>Regenerate recovery codes</button>
    {#if required}
      <p class="s" role="status">Your server requires two-factor, so it can't be turned off.</p>
    {:else}
      <button class="btn-danger" onclick={() => openSheet("disable")}>Disable 2FA</button>
    {/if}
  {:else}
    {#if disabledNote}
      <p class="ok" role="status">Two-factor is off for this account.</p>
      <PasskeysLeft count={disabledLeft} />
    {/if}
    <button class="btn-primary" onclick={() => goto("/enrol")}>Set up 2FA</button>
  {/if}
</div>

{#if showStorage && quota}
  <h2 class="section-title sec big">Libraries and storage</h2>
  <div class="card" data-testid="storage-card">
    {#if quota.unlimited}
      <div class="qline"><span class="t">Libraries</span><span class="s">No limit</span></div>
      <div class="qline"><span class="t">Storage</span><span class="s">No limit</span></div>
    {:else}
      <div class="qline">
        <span class="t">Libraries</span>
        <span class="s">{quota.ownedLibraries} of {quota.maxLibraries ?? 0} created</span>
      </div>
      {#if createReason}<p class="s" role="status">{createReason}</p>{/if}
    {/if}
    <button
      class="btn-secondary"
      disabled={!session.canCreateLibraries || session.offline}
      onclick={() => (newLib = true)}>New library</button>
    {#if !quota.unlimited}
      <div class="qline"><span class="t">Storage</span></div>
      <QuotaBar used={quota.usedBytes} max={quota.maxStorageBytes ?? 0} />
      {#if over}
        <p class="s bad" role="status">
          Over your limit by {compactBytes(quota.usedBytes - (quota.maxStorageBytes ?? 0))}. New uploads are blocked until you free space.
        </p>
      {/if}
    {/if}
    {#if session.uploadRow !== "hidden"}
      <a class="btn-secondary manage" href="/library/upload">Manage uploads</a>
    {/if}
  </div>
  <NewLibrarySheet
    open={newLib}
    onclose={() => (newLib = false)}
    oncreated={() => {
      newLib = false;
      toast.show("Library created.");
    }}
  />
{/if}

<h2 class="section-title sec big">Active sessions</h2>
<p class="s intro">Revoking a session signs that browser or device out at once.</p>
{#if sessionsError}<p class="alert msg" role="alert">{sessionsError}</p>{/if}
<PasskeysLeft count={revokedLeft} />
{#if sessions}
  <ul class="list" aria-label="Active sessions">
    {#each sessions as s (s.id)}
      <li class="srow">
        <span class="sico"><Icon name={s.kind === "device" ? "device" : "desktop"} size={18} /></span>
        <span class="txt">
          <span class="name">{sessionName(s)}</span>
          <span class="s" class:cur={s.current}>
            {s.current ? "This device" : `Last seen ${timeAgo(s.lastSeenAt)}`}
          </span>
        </span>
        {#if !s.current}
          <button
            class="revoke"
            aria-label={`Revoke session: ${sessionName(s)}`}
            disabled={revoking === s.id}
            onclick={() => revoke(s.id)}>Revoke</button>
        {/if}
      </li>
    {/each}
  </ul>
  {#if others.length === 0}<p class="s none">No other sessions are signed in.</p>{/if}
{/if}

<ConnectedApps />
</div>

<Sheet
  open={sheet !== null}
  title={codes ? "Your new recovery codes" : sheet === "regen" ? "Regenerate recovery codes" : "Disable two-factor"}
  onclose={closeSheet}
>
  {#if codes}
    <RecoveryCodes {codes} onfinish={closeSheet} finishLabel="Done" />
  {:else}
    <form onsubmit={submitSheet}>
      {#if canPasskey}
        <div class="pkrow"><PasskeyButton onproof={runSheet} disabled={sheetBusy} /></div>
      {/if}
      <p class="s intro2">
        {sheet === "regen"
          ? "Your old codes stop working once new ones are made."
          : "Sign-in will need only your password."}
        Enter your current password to continue.
      </p>
      <div class="field"><label for="sheet-pw">Current password</label>
        <input id="sheet-pw" class="input" type="password" autocomplete="current-password" bind:value={sheetPw} required /></div>
      {#if sheet === "disable" || totpOn || needCode}
        <div class="field"><label for="sheet-code">Authenticator code</label>
          <input id="sheet-code" class="input mono" inputmode="numeric" autocomplete="one-time-code" bind:value={sheetCode} required /></div>
      {/if}
      {#if sheetError}<p class="alert gap" role="alert">{sheetError}</p>{/if}
      <div class="btns">
        <button type="button" class="btn-secondary" onclick={closeSheet}>Cancel</button>
        {#if sheet === "disable"}
          <button type="submit" class="btn-danger" disabled={sheetBusy}>Disable 2FA</button>
        {:else}
          <button type="submit" class="btn-primary" disabled={sheetBusy}>Generate codes</button>
        {/if}
      </div>
    </form>
  {/if}
</Sheet>

<style>
  @media (min-width: 700px) {
    .page { max-width: var(--col); margin: 0 auto; }
  }
  .top { display: flex; align-items: center; gap: 4px; padding: 8px 8px 0; }
  .top h1 { font-family: var(--font-display); font-size: 22px; font-weight: 700; letter-spacing: -0.01em; }
  .back { width: 48px; height: 48px; display: flex; align-items: center; justify-content: center; }
  .sec { margin: 20px 16px 8px; }
  .check { display: flex; align-items: center; gap: 12px; min-height: 44px; font-size: 14px; cursor: pointer; }
  .check input { width: 20px; height: 20px; accent-color: var(--accent); flex: none; }
  .sec.big { margin-top: 32px; }
  .skiphelp { margin: 0; font-size: 13px; color: var(--text-2); }
  .form { margin: 0 16px; display: flex; flex-direction: column; gap: 4px; }
  .form .btn-primary { margin-top: 16px; height: 48px; }
  .ok { font-size: 13px; color: var(--ok); margin-top: 8px; }
  .form .alert { margin-top: 8px; }
  .card { margin: 0 16px; background: var(--surface-2); border-radius: 8px; padding: 16px; display: flex; flex-direction: column; gap: 12px; }
  .card .btn-primary { height: 48px; }
  .qline { display: flex; justify-content: space-between; align-items: baseline; gap: 12px; }
  .bad { color: var(--danger-text); }
  .manage { display: flex; align-items: center; justify-content: center; height: 48px; }
  .card .btn-secondary { height: 48px; }
  .tfhead { display: flex; align-items: center; gap: 12px; }
  .ico { width: 40px; height: 40px; flex: none; border-radius: 8px; background: var(--chip); color: var(--dim); display: flex; align-items: center; justify-content: center; }
  .ico.on { color: var(--ok); }
  .txt { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
  .t { font-size: 15px; font-weight: 600; }
  .s { font-size: 12px; color: var(--muted); line-height: 1.5; }
  .intro { margin: -4px 16px 8px; }
  .msg { margin: 0 16px 8px; }
  .list { list-style: none; margin: 0; padding: 0; }
  .srow { display: flex; align-items: center; gap: 12px; padding: 10px 8px 10px 16px; }
  .sico { width: 40px; height: 40px; flex: none; border-radius: 8px; background: var(--surface-2); color: var(--text-2); display: flex; align-items: center; justify-content: center; }
  .name { font-size: 14px; font-weight: 600; overflow-wrap: anywhere; }
  .cur { color: var(--accent-text); }
  .revoke { height: 48px; padding: 0 14px; border-radius: 24px; background: var(--chip); color: var(--danger-link); font-size: 13px; font-weight: 700; }
  .none { margin: 4px 16px 24px; font-size: 13px; }
  .intro2 { margin-top: 8px; }
  .pkrow { margin-top: 8px; }
  .pklink { align-self: flex-start; min-height: 44px; font-size: 13px; }
  .pknote { margin: 4px 0 0; font-size: 13px; }
  .gap { margin-top: 12px; }
  .btns { display: flex; gap: 8px; margin-top: 16px; }
  .btns > :global(button) { flex: 1; }
  .looks { border: 0; margin: 0; padding: 0; min-width: 0; display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; }
  .look { position: relative; display: flex; flex-direction: column; gap: 8px; padding: 10px; border-radius: 10px; cursor: pointer; background: var(--surface-2); border: 2px solid var(--border); }
  .look.on { border-color: var(--accent); }
  .look:focus-within, .seg label:focus-within { outline: 2px solid var(--accent); outline-offset: 2px; }
  .look input, .schemes input { position: absolute; opacity: 0; width: 1px; height: 1px; margin: 0; }
  .look-name { font-size: 14px; font-weight: 600; }
  .thumb { display: flex; flex-direction: column; height: 96px; border-radius: 6px; overflow: hidden; background: var(--bg); border: 1px solid var(--border); }
  .t-grid { flex: 1; display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 4px; padding: 8px; }
  .t-grid i { background: var(--chip); border-radius: 4px; }
  .t-bar { height: 10px; margin: 0 8px; border-radius: 4px; background: var(--surface-2); }
  .t-tabs { height: 14px; display: flex; justify-content: space-around; align-items: center; padding: 0 10px; }
  .t-tabs b { width: 8px; height: 4px; border-radius: 2px; background: var(--dim); }
  .t-tabs b:first-child { background: var(--accent); }
  .g-top { height: 16px; background: var(--topbar-bg); }
  .g-body { flex: 1; min-height: 0; display: flex; }
  .g-nav { width: 26px; background: var(--nav-bg); border-right: 1px solid var(--border); }
  .g-cards { flex: 1; display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 4px; padding: 6px; align-content: start; }
  .g-cards i { height: 26px; background: var(--surface); border-radius: var(--radius-card); box-shadow: var(--card-shadow); }
  .g-player { height: 12px; background: var(--player-bg); border-top: 2px solid var(--accent); }
  .schemes { border: 0; margin: 0; padding: 0; min-width: 0; display: flex; flex-direction: column; gap: 8px; }
  .schemes legend { font-size: 13px; font-weight: 600; color: var(--text-2); padding: 0; margin-bottom: 8px; }
  .seg { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 4px; background: var(--chip); border-radius: 10px; padding: 4px; }
  .seg label { position: relative; display: flex; align-items: center; justify-content: center; min-height: 40px; border-radius: 7px; cursor: pointer; font-size: 13px; font-weight: 600; color: var(--text-2); }
  .seg label.on { background: var(--accent); color: var(--on-accent); }
</style>
