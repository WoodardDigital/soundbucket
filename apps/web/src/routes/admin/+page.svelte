<script lang="ts">
import type { MusicRequestMode } from "@soundbucket/api";
import AdminPasskeys from "$lib/admin/AdminPasskeys.svelte";
import BandwidthAdmin from "$lib/admin/BandwidthAdmin.svelte";
import ConnectionsAdmin from "$lib/admin/ConnectionsAdmin.svelte";
import LibrariesAdmin from "$lib/admin/LibrariesAdmin.svelte";
import LidarrStatusCard from "$lib/admin/LidarrStatusCard.svelte";
import { shownName } from "$lib/admin/names";
import ReportedSegmentsAdmin from "$lib/admin/ReportedSegmentsAdmin.svelte";
import SharesAdmin from "$lib/admin/SharesAdmin.svelte";
import YouTubeAdmin from "$lib/admin/YouTubeAdmin.svelte";
import {
  type AdminGrant,
  type AdminInvite,
  type AdminLibrary,
  type AdminUser,
  ApiError,
  api,
  type GrantRole,
} from "$lib/api/client";
import StepUpDialog from "$lib/auth/StepUpDialog.svelte";
import { session } from "$lib/auth/session.svelte";
import { isStepUpCancelled, proofFields, withStepUp } from "$lib/auth/step-up.svelte";
import { requestsStore } from "$lib/requests/store.svelte";
import { sharesStore } from "$lib/shares/store.svelte";
import Icon from "$lib/ui/Icon.svelte";
import QuotaBar from "$lib/ui/QuotaBar.svelte";
import { compactBytes, parseSize, type SizeUnit, toField } from "$lib/upload/format";

type Tab = "users" | "invites" | "bandwidth" | "requests" | "connections" | "youtube" | "shares";
type Level = "none" | GrantRole | "listener_upload";

const BASE_TABS: { id: Tab; label: string }[] = [
  { id: "users", label: "Users" },
  { id: "invites", label: "Invites" },
  { id: "bandwidth", label: "Bandwidth" },
  { id: "connections", label: "Connections" },
  { id: "youtube", label: "YouTube" },
];
// Album requests exist only when Lidarr is set up on the server.
const TABS = $derived([
  ...BASE_TABS,
  // Shared clips exist only while sharing is on.
  ...(sharesStore.enabled ? [{ id: "shares" as Tab, label: "Shares" }] : []),
  ...(requestsStore.enabled ? [{ id: "requests" as Tab, label: "Requests" }] : []),
]);
const MODES: { id: MusicRequestMode; label: string }[] = [
  { id: "off", label: "Off" },
  { id: "approval", label: "Needs approval" },
  { id: "auto", label: "Automatic" },
];
const KIND_LABEL = { book: "Audiobooks", sermon: "Sermons", music: "Music", podcast: "Podcasts" };
const LEVELS: { id: "none" | GrantRole; label: string }[] = [
  { id: "none", label: "None" },
  { id: "listener", label: "Listener" },
  { id: "library_admin", label: "Library admin" },
];
const EXPIRIES = [1, 7, 30];

let tab = $state<Tab>("users");
let loaded = $state(false);
let error = $state<string | null>(null);
let users = $state<AdminUser[]>([]);
let libs = $state<AdminLibrary[]>([]);
let grants = $state<Record<string, AdminGrant[]>>({});
let invites = $state<AdminInvite[]>([]);

let selId = $state<string | null>(null);
let resetLink = $state<{ userId: string; link: string; expiresAt: number } | null>(null);
let revokedFor = $state<string | null>(null);
let copied = $state("");
let actionError = $state<string | null>(null);

let invGrants = $state<Record<string, Level>>({});
let invDays = $state(7);
let invError = $state(false);
let invLink = $state("");
let invDaysShown = $state(7);

let invLibCount = $state("0");
let invStorage = $state("0");
let invUnit = $state<SizeUnit>("GB");
let invTouched = $state(false);
// phase 6: Google Drive access and the Drive library cap (blank = the server default)
let invDrive = $state(false);
let invAdmin = $state(false);
let totpResetFor = $state<string | null>(null);
let invDriveCap = $state("");
// phase 7: album requests mode and the optional per-day limit (blank = the server default)
let invMode = $state<MusicRequestMode>("off");
let invPerDay = $state("");

// user detail: allowances
let uLibs = $state("0");
let uStorage = $state("0");
let uUnit = $state<SizeUnit>("GB");
let uDrive = $state(false);
let uDriveCap = $state("");
let uPerDay = $state("");
let uReqError = $state<string | null>(null);
let uReqSaved = $state(false);
let uError = $state<string | null>(null);
let uSaved = $state(false);
// user detail: private admin-only name
let uLabel = $state("");
let uLabelError = $state<string | null>(null);
let uLabelSaved = $state(false);

const sel = $derived(users.find((u) => u.id === selId) ?? null);
const pendingInvites = $derived(invites.filter((i) => i.status === "ok"));

function parseCount(text: string, max: number): number | null {
  const t = text.trim();
  if (!/^\d+$/.test(t)) return null;
  const n = Number(t);
  return n <= max ? n : null;
}
const invLibParsed = $derived(parseCount(invLibCount, 50));
const invStorageParsed = $derived(parseSize(invStorage, invUnit));
const uLibsParsed = $derived(parseCount(uLibs, 1000));
const uStorageParsed = $derived(parseSize(uStorage, uUnit));
/** Blank means "use the server default" (sent as null); anything else must be 0 to 50. */
const invDriveParsed = $derived(invDriveCap.trim() === "" ? null : parseCount(invDriveCap, 50));
const invDriveBad = $derived(invDriveCap.trim() !== "" && invDriveParsed === null);
const uDriveParsed = $derived(uDriveCap.trim() === "" ? null : parseCount(uDriveCap, 50));
const uDriveBad = $derived(uDriveCap.trim() !== "" && uDriveParsed === null);
const invPerDayParsed = $derived(invPerDay.trim() === "" ? null : parseCount(invPerDay, 10_000));
const invPerDayBad = $derived(invPerDay.trim() !== "" && invPerDayParsed === null);
const uPerDayParsed = $derived(uPerDay.trim() === "" ? null : parseCount(uPerDay, 10_000));
const uPerDayBad = $derived(uPerDay.trim() !== "" && uPerDayParsed === null);

function msg(err: unknown, fallback: string): string {
  if (err instanceof ApiError) {
    if (err.code === "self_target_refused") {
      return "Use Account security for your own password and two-factor sign-in.";
    }
    if (err.code === "last_admin") return "That would leave no active admin.";
    if (err.isNetwork) return "Can't reach the server.";
    return err.message || fallback;
  }
  return fallback;
}

async function load(): Promise<void> {
  error = null;
  try {
    const [u, l, i] = await Promise.all([
      api.adminUsers(),
      api.adminLibraries(),
      api.adminInvites(),
    ]);
    users = u.users;
    libs = l.libraries;
    invites = i.invites;
    const g = await Promise.all(l.libraries.map((x) => api.adminGrants(x.id)));
    const map: Record<string, AdminGrant[]> = {};
    l.libraries.forEach((x, n) => {
      map[x.id] = g[n]?.grants ?? [];
    });
    grants = map;
    invGrants = Object.fromEntries(l.libraries.map((x) => [x.id, "none" as Level]));
  } catch (err) {
    error = msg(err, "Couldn't load the admin area.");
  }
  loaded = true;
}

$effect(() => {
  if (session.isAdmin) {
    void load();
    void requestsStore.load();
  } else loaded = true;
});

function levelOf(userId: string, libId: string): "none" | GrantRole {
  return grants[libId]?.find((g) => g.userId === userId)?.role ?? "none";
}

async function setLevel(userId: string, libId: string, level: "none" | GrantRole): Promise<void> {
  actionError = null;
  const cur = grants[libId]?.find((g) => g.userId === userId);
  try {
    if (level === "none") {
      if (cur) await api.adminRemoveGrant(libId, userId);
      grants[libId] = (grants[libId] ?? []).filter((g) => g.userId !== userId);
    } else {
      const keep = level === "listener" && cur?.role === "listener" && cur.canUpload === true;
      const r = await api.adminSetGrant(libId, userId, level, cur?.canDownload ?? true, keep);
      grants[libId] = [...(grants[libId] ?? []).filter((g) => g.userId !== userId), r.grant];
    }
  } catch (err) {
    actionError = msg(err, "Couldn't change access.");
  }
}

async function setCanUpload(userId: string, libId: string, value: boolean): Promise<void> {
  actionError = null;
  const cur = grants[libId]?.find((g) => g.userId === userId);
  if (cur?.role !== "listener") return;
  try {
    const r = await api.adminSetGrant(libId, userId, "listener", cur.canDownload, value);
    grants[libId] = [...(grants[libId] ?? []).filter((g) => g.userId !== userId), r.grant];
  } catch (err) {
    actionError = msg(err, "Couldn't change access.");
  }
}

async function saveQuota(u: AdminUser): Promise<void> {
  uSaved = false;
  if (uLibsParsed === null || uStorageParsed === null) {
    uError = "Check the numbers: whole libraries (0 to 1000) and a storage size.";
    return;
  }
  if (uDriveBad) {
    uError =
      "Google Drive libraries: a whole number from 0 to 50, or blank for the server default.";
    return;
  }
  uError = null;
  // Drive fields go only when they changed, so a save that leaves them alone is unchanged on the wire.
  const driveChanged =
    uDrive !== (u.canUseDrive ?? false) || uDriveParsed !== (u.maxDriveLibraries ?? null);
  try {
    replaceUser(
      (
        await api.adminUpdateUser(u.id, {
          maxLibraries: uLibsParsed,
          maxStorageBytes: uStorageParsed,
          ...(driveChanged ? { canUseDrive: uDrive, maxDriveLibraries: uDriveParsed } : {}),
        })
      ).user,
    );
    uSaved = true;
  } catch (err) {
    uError = msg(err, "Couldn't save the allowance.");
  }
}

const LABEL_MAX = 64;

async function saveLabel(u: AdminUser, value: string | null): Promise<void> {
  uLabelSaved = false;
  const next = value === null ? null : value.trim();
  if (next !== null && next.length > LABEL_MAX) {
    uLabelError = `Keep the name to ${LABEL_MAX} characters or fewer.`;
    return;
  }
  uLabelError = null;
  try {
    const r = (await api.adminUpdateUser(u.id, { adminLabel: next === "" ? null : next })).user;
    replaceUser(r);
    uLabel = r.adminLabel ?? "";
    uLabelSaved = true;
  } catch (err) {
    uLabelError = msg(err, "Couldn't save the name.");
  }
}

async function setRequestMode(u: AdminUser, mode: MusicRequestMode): Promise<void> {
  uReqSaved = false;
  uReqError = null;
  try {
    replaceUser((await api.adminUpdateUser(u.id, { musicRequests: mode })).user);
    uReqSaved = true;
  } catch (err) {
    uReqError = msg(err, "Couldn't change album requests.");
  }
}

async function saveRequestsPerDay(u: AdminUser): Promise<void> {
  uReqSaved = false;
  if (uPerDayBad) {
    uReqError =
      "Requests per day: a whole number from 0 to 10000, or blank for the server default.";
    return;
  }
  uReqError = null;
  try {
    replaceUser((await api.adminUpdateUser(u.id, { musicRequestsPerDay: uPerDayParsed })).user);
    uReqSaved = true;
  } catch (err) {
    uReqError = msg(err, "Couldn't save the daily limit.");
  }
}

function replaceUser(u: AdminUser): void {
  users = users.map((x) => (x.id === u.id ? u : x));
}

function absolute(path: string, code: string | undefined, url: string | undefined): string {
  return url ?? `${location.origin}${path}${code ?? ""}`;
}

async function copy(text: string, key: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    // clipboard may be unavailable; the field is still selectable
  }
  copied = key;
}

function openUser(id: string): void {
  selId = id;
  const u = users.find((x) => x.id === id);
  uLibs = String(u?.maxLibraries ?? 0);
  const f = toField(u?.maxStorageBytes ?? 0);
  uStorage = f.value;
  uUnit = f.unit;
  uDrive = u?.canUseDrive ?? false;
  uDriveCap = u?.maxDriveLibraries == null ? "" : String(u.maxDriveLibraries);
  uPerDay = u?.musicRequestsPerDay == null ? "" : String(u.musicRequestsPerDay);
  uReqError = null;
  uReqSaved = false;
  uError = null;
  uSaved = false;
  uLabel = u?.adminLabel ?? "";
  uLabelError = null;
  uLabelSaved = false;
  resetLink = null;
  totpResetFor = null;
  revokedFor = null;
  copied = "";
  actionError = null;
}

async function resetPassword(u: AdminUser): Promise<void> {
  actionError = null;
  copied = "";
  try {
    const r = await withStepUp((proof) => api.adminResetPassword(u.id, proofFields(proof)));
    resetLink = { userId: u.id, link: absolute("/reset/", r.code, r.url), expiresAt: r.expiresAt };
  } catch (err) {
    if (isStepUpCancelled(err)) return;
    actionError = msg(err, "Couldn't make a reset link.");
  }
}

async function resetTotp(u: AdminUser): Promise<void> {
  actionError = null;
  copied = "";
  try {
    await withStepUp((proof) => api.adminResetTotp(u.id, proofFields(proof)));
    replaceUser({ ...u, totpEnabled: false });
    totpResetFor = u.id;
  } catch (err) {
    if (isStepUpCancelled(err)) return;
    actionError = msg(err, "Couldn't turn off two-factor.");
  }
}

async function revokeSessions(u: AdminUser): Promise<void> {
  actionError = null;
  try {
    await api.adminRevokeSessions(u.id);
    revokedFor = u.id;
  } catch (err) {
    actionError = msg(err, "Couldn't revoke sessions.");
  }
}

async function toggleDisabled(u: AdminUser): Promise<void> {
  actionError = null;
  try {
    replaceUser((await api.adminUpdateUser(u.id, { disabled: !u.disabled })).user);
  } catch (err) {
    actionError = msg(err, "Couldn't change the account.");
  }
}

function libName(id: string): string {
  return libs.find((l) => l.id === id)?.name ?? "Unknown library";
}

function summarise(
  g: { libraryId: string; role: GrantRole; canUpload?: boolean }[],
  extra?: { maxLibraries?: number; maxStorageBytes?: number },
): string {
  const parts = g.map(
    (x) => `${libName(x.libraryId)}: ${x.role === "library_admin" ? "library admin" : "listener"}`,
  );
  let text = parts.length ? parts.join(", ") : "No library access";
  const uploadTo = g
    .filter((x) => x.role === "listener" && x.canUpload)
    .map((x) => libName(x.libraryId));
  if (uploadTo.length) text += `, can upload to ${uploadTo.join(", ")}`;
  const n = extra?.maxLibraries ?? 0;
  if (n > 0) text += `, ${n} ${n === 1 ? "library" : "libraries"}`;
  if ((extra?.maxStorageBytes ?? 0) > 0) text += `, ${compactBytes(extra?.maxStorageBytes ?? 0)}`;
  return text;
}

function expiresText(at: number): string {
  const days = Math.max(0, Math.round((at - Date.now()) / 86_400_000));
  if (days === 0) return "Expires today";
  return `Expires in ${days} ${days === 1 ? "day" : "days"}`;
}

async function revokeInvite(i: AdminInvite): Promise<void> {
  actionError = null;
  try {
    await api.adminRevokeInvite(i.id);
    invites = invites.map((x) => (x.id === i.id ? { ...x, status: "revoked" } : x));
  } catch (err) {
    actionError = msg(err, "Couldn't revoke the invite.");
  }
}

async function createInvite(): Promise<void> {
  actionError = null;
  invTouched = true;
  const chosen = libs
    .filter((l) => invGrants[l.id] && invGrants[l.id] !== "none")
    .map((l) => {
      const lv = invGrants[l.id] as Level;
      return {
        libraryId: l.id,
        role: (lv === "library_admin" ? "library_admin" : "listener") as GrantRole,
        canDownload: true,
        canUpload: lv === "listener_upload",
      };
    });
  if (chosen.length === 0) {
    invError = true;
    invLink = "";
    return;
  }
  invError = false;
  if (invLibParsed === null || invStorageParsed === null || invPerDayBad) {
    invLink = "";
    return;
  }
  try {
    const body = {
      expiresInHours: invDays * 24,
      grants: chosen,
      maxLibraries: invLibParsed,
      maxStorageBytes: invStorageParsed,
      // off by default: sent only when turned on, and the cap only when typed
      ...(invDrive ? { canUseDrive: true } : {}),
      ...(invDrive && invDriveParsed !== null ? { maxDriveLibraries: invDriveParsed } : {}),
      // album requests: sent only when turned on, the daily limit only when typed
      ...(requestsStore.enabled && invMode !== "off"
        ? {
            musicRequests: invMode,
            ...(invPerDayParsed !== null ? { musicRequestsPerDay: invPerDayParsed } : {}),
          }
        : {}),
      ...(invAdmin ? { makeAdmin: true } : {}),
    };
    const r = invAdmin
      ? await withStepUp((proof) => api.adminCreateInvite({ ...body, ...proofFields(proof) }))
      : await api.adminCreateInvite(body);
    invLink = absolute("/invite/", r.code, r.url);
    invDaysShown = invDays;
    copied = "";
    invites = (await api.adminInvites()).invites;
  } catch (err) {
    if (isStepUpCancelled(err)) return;
    actionError = msg(err, "Couldn't create the invite.");
  }
}

function tabKey(e: KeyboardEvent): void {
  const i = TABS.findIndex((t) => t.id === tab);
  let n = i;
  if (e.key === "ArrowRight") n = (i + 1) % TABS.length;
  else if (e.key === "ArrowLeft") n = (i + TABS.length - 1) % TABS.length;
  else return;
  e.preventDefault();
  tab = (TABS[n] as (typeof TABS)[number]).id;
  document.getElementById(`atab-${tab}`)?.focus();
}
</script>

<svelte:head><title>Admin · SoundBucket</title></svelte:head>

{#snippet badges(u: AdminUser)}
  <span class="badges">
    <span class="badge" class:admin={u.isAdmin}>{u.isAdmin ? "Admin" : "Member"}</span>
    <span class="badge" class:tfon={u.totpEnabled} class:tfoff={!u.totpEnabled}>
      {u.totpEnabled ? "2FA on" : "2FA off"}
    </span>
    {#if u.disabled}<span class="badge off">Disabled</span>{/if}
  </span>
{/snippet}

<StepUpDialog />

<div class="wrap">
  <div class="top" class:bare={!sel}>
    {#if sel}
      <button class="back" aria-label="Back to users" onclick={() => (selId = null)}>
        <Icon name="back" />
      </button>
    {/if}
    <h1 class="page-title">{sel ? shownName(sel) : "Admin"}</h1>
  </div>

  {#if !session.isAdmin}
    <p class="empty" role="alert">Only admins can open this area.</p>
  {:else if !loaded}
    <p class="empty" aria-busy="true">Loading…</p>
  {:else if error}
    <div class="pad"><div class="alert" role="alert"><Icon name="alert" size={20} />{error}</div></div>
    <div class="pad"><button class="btn-secondary" onclick={() => load()}>Try again</button></div>
  {:else}
    {#if !sel}
      <div class="tabs" role="tablist" aria-label="Admin sections">
        {#each TABS as t (t.id)}
          <button
            id={`atab-${t.id}`}
            role="tab"
            aria-selected={tab === t.id}
            tabindex={tab === t.id ? 0 : -1}
            class:on={tab === t.id}
            onclick={() => (tab = t.id)}
            onkeydown={tabKey}>{t.label}</button
          >
        {/each}
      </div>
    {/if}

    {#if actionError}
      <div class="pad"><div class="alert" role="alert"><Icon name="alert" size={20} />{actionError}</div></div>
    {/if}

    {#if sel}
      <div class="detail">
        {@render badges(sel)}
        <span class="meta">@{sel.username} · Joined {new Date(sel.createdAt).toLocaleDateString()}</span>
      </div>

      <h2 class="h2">Name</h2>
      <div class="field">
        <label for="u-label">Name (only admins see this)</label>
        <input
          id="u-label"
          class="input"
          maxlength={LABEL_MAX}
          autocomplete="off"
          placeholder="For example, Uncle Dave"
          bind:value={uLabel}
          oninput={() => (uLabelSaved = false)}
          aria-describedby="u-label-note"
          aria-invalid={uLabelError !== null}
        />
        <span id="u-label-note" class="note0">
          A private label for accounts with a cryptic username. The person never sees it.
        </span>
      </div>
      <div class="actions row">
        <button class="pill" onclick={() => saveLabel(sel, uLabel)}>Save name</button>
        <button class="pill" disabled={!sel.adminLabel && uLabel === ""} onclick={() => saveLabel(sel, null)}>Clear name</button>
      </div>
      {#if uLabelError}<p class="err lerr" role="alert">{uLabelError}</p>{/if}
      {#if uLabelSaved}<p class="ok lerr" role="status">Saved.</p>{/if}

      <h2 class="h2">Uploads and storage</h2>
      {#if sel.isAdmin}
        <p class="note">Admins have no limits.</p>
      {:else}
        <div class="two">
          <div class="field">
            <label for="u-libs">Libraries they can create</label>
            <input id="u-libs" class="input" inputmode="numeric" bind:value={uLibs} oninput={() => (uSaved = false)} aria-invalid={uLibsParsed === null} />
          </div>
          <div class="field">
            <label for="u-storage">Storage allowance</label>
            <div class="linkrow">
              <input id="u-storage" class="input" inputmode="decimal" bind:value={uStorage} oninput={() => (uSaved = false)} aria-invalid={uStorageParsed === null} />
              <select aria-label="Storage unit" bind:value={uUnit}><option>GB</option><option>MB</option></select>
            </div>
          </div>
        </div>
        <p class="note">0 means none. Uploading needs both an upload grant and storage allowance.</p>
        <label class="field">
          <input type="checkbox" bind:checked={uDrive} oninput={() => (uSaved = false)} />
          Can connect Google Drive
        </label>
        <div class="field">
          <label for="u-drive-cap">Google Drive libraries (blank for the server default)</label>
          <input id="u-drive-cap" class="input" inputmode="numeric" bind:value={uDriveCap} oninput={() => (uSaved = false)} aria-invalid={uDriveBad} aria-describedby="u-drive-note" />
          <span id="u-drive-note" class="note">
            Drive libraries use the owner's Google storage and scan allowance, not this server's storage. Currently {sel.driveLibraries ?? 0} of {uDriveParsed ?? "the server default"}.
          </span>
        </div>
        <div class="actions">
          <button class="pill" onclick={() => saveQuota(sel)}>Save</button>
          {#if uError}<p class="err" role="alert">{uError}</p>{/if}
          {#if uSaved}<p class="ok" role="status">Saved.</p>{/if}
        </div>
        <div class="usage">
          <span class="meta">
            {compactBytes(sel.usedBytes ?? 0)} used · owns {sel.ownedLibraries ?? 0} {(sel.ownedLibraries ?? 0) === 1 ? "library" : "libraries"}
          </span>
          {#if (sel.maxStorageBytes ?? 0) > 0}
            <QuotaBar used={sel.usedBytes ?? 0} max={sel.maxStorageBytes ?? 0} />
          {/if}
        </div>
      {/if}

      {#if requestsStore.enabled}
        <h2 class="h2">Album requests</h2>
        {#if sel.isAdmin}
          <p class="note">Admins can always request albums, and they are fetched at once.</p>
        {:else}
          <p class="note">
            Lets them ask for albums that aren't in the library. They also need access to the Lidarr music library.
          </p>
          <div class="grant">
            <div class="seg" role="group" aria-label={`Album requests for ${shownName(sel)}`}>
              {#each MODES as m (m.id)}
                <button aria-pressed={(sel.musicRequests ?? "off") === m.id} class:on={(sel.musicRequests ?? "off") === m.id} onclick={() => setRequestMode(sel, m.id)}>{m.label}</button>
              {/each}
            </div>
          </div>
          <div class="field">
            <label for="u-per-day">Requests per day (blank for the server default)</label>
            <input id="u-per-day" class="input" inputmode="numeric" bind:value={uPerDay} oninput={() => (uReqSaved = false)} aria-invalid={uPerDayBad} />
          </div>
          <div class="actions">
            <button class="pill" onclick={() => saveRequestsPerDay(sel)}>Save daily limit</button>
            {#if uReqError}<p class="err" role="alert">{uReqError}</p>{/if}
            {#if uReqSaved}<p class="ok" role="status">Saved.</p>{/if}
          </div>
        {/if}
      {/if}

      <h2 class="h2">Library access</h2>
      {#if sel.isAdmin}
        <p class="note">Admins manage every library, so there are no per-library grants to set.</p>
      {:else}
        <p class="note">Grants are set per library. Library admins can upload (needs storage allowance) and manage that library.</p>
        {#each libs as l (l.id)}
          {@const v = levelOf(sel.id, l.id)}
          <div class="grant">
            <span class="grow"><span class="gname">{l.name}</span><span class="meta">{KIND_LABEL[l.kind]}</span></span>
            <div class="seg" role="group" aria-label={`${l.name} access for ${shownName(sel)}`}>
              {#each LEVELS as lv (lv.id)}
                <button aria-pressed={v === lv.id} class:on={v === lv.id} onclick={() => setLevel(sel.id, l.id, lv.id)}>{lv.label}</button>
              {/each}
            </div>
            {#if v === "listener" && l.kind !== "podcast"}
              {@const on = grants[l.id]?.find((g) => g.userId === sel.id)?.canUpload === true}
              <div class="swrow">
                <span class="swl" aria-hidden="true">Can upload</span>
                <button
                  class="sw"
                  role="switch"
                  aria-checked={on}
                  aria-label={`Can upload to ${l.name}`}
                  class:on
                  onclick={() => setCanUpload(sel.id, l.id, !on)}
                ><span class="knob"></span></button>
              </div>
            {:else if v === "library_admin" && l.kind !== "podcast"}
              <span class="note0">Library admins can upload (needs storage allowance).</span>
            {/if}
          </div>
        {/each}
      {/if}

      <h2 class="h2">Account actions</h2>
      <div class="actions">
        {#if sel.id === session.me?.id}
          <p class="note0" id="self-note">
            This is your own account. Change your password or two-factor sign-in in
            <a href="/library/account">Account security</a>.
          </p>
        {:else}
        <button class="pill" onclick={() => resetPassword(sel)}>Reset password</button>
        {#if resetLink && resetLink.userId === sel.id}
          <div class="linkbox">
            <label for="reset-link">One-time reset link</label>
            <div class="linkrow">
              <input id="reset-link" class="input" type="text" readonly value={resetLink.link} />
              <button class="copy" aria-label="Copy reset link" onclick={() => copy(resetLink?.link ?? "", "reset")}>
                {copied === "reset" ? "Copied" : "Copy"}
              </button>
            </div>
            <span class="note0">The link works once. There is no email, so send it to {shownName(sel)} yourself.</span>
            {#if (sel.passkeyCount ?? 0) > 0}
              <span class="note0">This does not remove their {sel.passkeyCount} {sel.passkeyCount === 1 ? "passkey" : "passkeys"}.</span>
            {/if}
          </div>
        {/if}
        {#if sel.totpEnabled}
          <button class="pill" onclick={() => resetTotp(sel)}>Turn off two-factor</button>
        {/if}
        {#if totpResetFor === sel.id}
          <p class="ok" role="status">Two-factor is off for {shownName(sel)}. They can set it up again after signing in.</p>
        {/if}
        <AdminPasskeys user={sel} onchange={(n) => replaceUser({ ...sel, passkeyCount: n })} />
        {/if}
        <button class="pill" onclick={() => revokeSessions(sel)}>Revoke sessions</button>
        {#if revokedFor === sel.id}
          <p class="ok" role="status">All of this user's sessions are revoked. They will have to sign in again.</p>
        {/if}
        <button class="pill danger" onclick={() => toggleDisabled(sel)}>
          {sel.disabled ? "Enable account" : "Disable account"}
        </button>
      </div>
    {:else if tab === "users"}
      <ul class="list">
        {#each users as u (u.id)}
          <li>
            <button class="urow" aria-label={`Open ${shownName(u)}${u.adminLabel ? ` (${u.username})` : ""}`} onclick={() => openUser(u.id)}>
              <span class="av">{shownName(u).charAt(0).toUpperCase()}</span>
              <span class="grow">
                <span class="gname">{shownName(u)}</span>
                {#if u.adminLabel}<span class="meta">@{u.username}</span>{/if}
                {@render badges(u)}
              </span>
              <Icon name="chevron" size={18} />
            </button>
          </li>
        {/each}
      </ul>
      <section aria-labelledby="libs-h">
        <h2 id="libs-h" class="h2">Libraries</h2>
        <LibrariesAdmin />
      </section>
    {:else if tab === "connections"}
      <ConnectionsAdmin />
    {:else if tab === "shares"}
      <SharesAdmin />
    {:else if tab === "youtube"}
      <YouTubeAdmin />
      <ReportedSegmentsAdmin />
    {:else if tab === "bandwidth"}
      <BandwidthAdmin />
    {:else if tab === "requests"}
      <LidarrStatusCard />
    {:else if tab === "invites"}
      <h2 class="h2">Pending invites</h2>
      {#if pendingInvites.length === 0}<p class="note">No pending invites.</p>{/if}
      {#each pendingInvites as v (v.id)}
        <div class="irow">
          <span class="ico"><Icon name="copy" size={18} /></span>
          <span class="grow">
            <span class="gname sm">{summarise(v.grants, v)}</span>
            <span class="meta">{expiresText(v.expiresAt)}</span>
          </span>
          <button class="rev" aria-label={`Revoke invite: ${summarise(v.grants, v)}`} onclick={() => revokeInvite(v)}>Revoke</button>
        </div>
      {/each}

      <h2 class="h2">New invite</h2>
      <p class="note">Choose a role per library. Whoever opens the link creates their own account.</p>
      {#each libs as l (l.id)}
        <div class="field">
          <label for={`inv-lib-${l.id}`}><span>{l.name}</span><span class="meta">· {KIND_LABEL[l.kind]}</span></label>
          <select id={`inv-lib-${l.id}`} bind:value={invGrants[l.id]} onchange={() => (invError = false)}>
            <option value="none">No access</option>
            <option value="listener">Listener</option>
            {#if l.kind !== "podcast"}<option value="listener_upload">Listener, can upload</option>{/if}
            <option value="library_admin">Library admin</option>
          </select>
        </div>
      {/each}
      <div class="two">
        <div class="field">
          <label for="inv-libs">Libraries they can create</label>
          <input id="inv-libs" class="input" inputmode="numeric" bind:value={invLibCount} aria-invalid={invTouched && invLibParsed === null} />
          {#if invLibParsed === null}<span class="err" role="alert">Enter a whole number from 0 to 50.</span>{/if}
        </div>
        <div class="field">
          <label for="inv-storage">Storage allowance</label>
          <div class="linkrow">
            <input id="inv-storage" class="input" inputmode="decimal" bind:value={invStorage} aria-invalid={invTouched && invStorageParsed === null} />
            <select aria-label="Storage unit" bind:value={invUnit}><option>GB</option><option>MB</option></select>
          </div>
          {#if invStorageParsed === null}<span class="err" role="alert">Enter a size, for example 10.</span>{/if}
        </div>
      </div>
      <p class="note">0 means none. You can change this later on the user.</p>
      <label class="field">
        <input type="checkbox" bind:checked={invAdmin} />
        Make this person an admin (asks for your password)
      </label>
      <label class="field">
        <input type="checkbox" bind:checked={invDrive} />
        Can connect Google Drive
      </label>
      {#if invDrive}
        <div class="field">
          <label for="inv-drive-cap">Google Drive libraries (blank for the server default)</label>
          <input id="inv-drive-cap" class="input" inputmode="numeric" bind:value={invDriveCap} aria-invalid={invDriveBad} />
          {#if invDriveBad}<span class="err" role="alert">Enter a whole number from 0 to 50, or leave it blank.</span>{/if}
        </div>
      {/if}
      {#if requestsStore.enabled}
        <div class="field">
          <label for="inv-requests">Album requests</label>
          <select id="inv-requests" bind:value={invMode}>
            {#each MODES as m (m.id)}<option value={m.id}>{m.label}</option>{/each}
          </select>
        </div>
        {#if invMode !== "off"}
          <div class="field">
            <label for="inv-per-day">Requests per day (blank for the server default)</label>
            <input id="inv-per-day" class="input" inputmode="numeric" bind:value={invPerDay} aria-invalid={invPerDayBad} />
            {#if invPerDayBad}<span class="err" role="alert">Enter a whole number from 0 to 10000, or leave it blank.</span>{/if}
          </div>
        {/if}
      {/if}
      <div class="field">
        <span id="exp-label" class="lbl">Link expires after</span>
        <div class="seg" role="group" aria-labelledby="exp-label">
          {#each EXPIRIES as n (n)}
            <button aria-pressed={invDays === n} class:on={invDays === n} onclick={() => (invDays = n)}>
              {n} {n === 1 ? "day" : "days"}
            </button>
          {/each}
        </div>
      </div>
      <div class="actions">
        <button class="btn-primary pillbig" onclick={createInvite}>Create invite link</button>
        {#if invError}<p class="err" role="alert">Give the invite access to at least one library.</p>{/if}
        {#if invLink}
          <div class="linkbox">
            <label for="invite-link">Invite link · expires in {invDaysShown} {invDaysShown === 1 ? "day" : "days"}</label>
            <div class="linkrow">
              <input id="invite-link" class="input" type="text" readonly value={invLink} />
              <button class="copy" aria-label="Copy invite link" onclick={() => copy(invLink, "invite")}>
                {copied === "invite" ? "Copied" : "Copy"}
              </button>
            </div>
          </div>
        {/if}
      </div>
    {/if}
  {/if}
</div>

<style>
  .wrap { padding: 8px 0 32px; }
  @media (min-width: 700px) {
    .wrap { max-width: var(--col); margin: 0 auto; }
  }
  .top { display: flex; align-items: center; gap: 4px; padding: 0 8px; }
  .top.bare { padding: 0 16px; }
  .back { width: 44px; height: 44px; display: flex; align-items: center; justify-content: center; border-radius: 50%; }
  .top :global(.page-title) { font-size: 22px; }
  .pad { padding: 8px 16px 0; }
  .empty { margin: 48px 16px; text-align: center; color: var(--muted); font-size: 14px; }
  .tabs { display: flex; margin: 0 16px; border-bottom: 1px solid var(--border); }
  .tabs button { flex: 1; min-width: 0; padding: 0 2px; height: 44px; font-size: 13px; font-weight: 700; color: var(--muted); border-bottom: 2px solid transparent; }
  .tabs button.on { color: var(--text); border-bottom-color: var(--accent); }
  .list { list-style: none; margin: 4px 0 0; padding: 0; }
  .urow { width: 100%; min-height: 68px; display: flex; align-items: center; gap: 12px; padding: 8px 16px; text-align: left; border-bottom: 1px solid var(--surface-2); color: var(--muted); }
  .av { width: 40px; height: 40px; flex: none; border-radius: 50%; background: var(--chip); display: flex; align-items: center; justify-content: center; font-weight: 700; font-size: 15px; color: var(--text); }
  .grow { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 4px; }
  .gname { font-size: 15px; font-weight: 600; color: var(--text); }
  .gname.sm { font-size: 14px; }
  .meta { font-size: 12px; color: var(--muted); }
  .actions.row { flex-direction: row; flex-wrap: wrap; }
  .lerr { margin: 4px 16px 0; }
  .badges { display: flex; gap: 6px; flex-wrap: wrap; }
  .badge { height: 22px; padding: 0 8px; border-radius: 11px; font-size: 11px; font-weight: 700; display: inline-flex; align-items: center; background: var(--chip); color: var(--text-2); }
  .badge.admin { background: var(--accent); color: var(--on-accent); }
  .badge.tfon { background: var(--ok-bg); color: var(--ok); }
  .badge.tfoff { background: var(--accent-bg); color: var(--accent-text); }
  .badge.off { background: var(--bad-bg); color: var(--danger-link); }
  .detail { padding: 16px 16px 0; display: flex; flex-direction: column; gap: 6px; }
  .h2 { margin: 24px 16px 6px; font-family: var(--font-display); font-size: 18px; font-weight: 700; }
  .note { margin: 0 16px 8px; font-size: 13px; line-height: 1.5; color: var(--muted); }
  .note0 { font-size: 12px; line-height: 1.5; color: var(--muted); }
  .grant { padding: 8px 16px 10px; display: flex; flex-direction: column; gap: 8px; }
  .grant .grow { flex-direction: row; justify-content: space-between; align-items: baseline; }
  .seg { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 4px; background: var(--surface-2); border-radius: 22px; padding: 3px; }
  .seg button { height: 38px; border-radius: 19px; font-size: 12px; font-weight: 700; color: var(--text-2); }
  .seg button.on { background: var(--accent); color: var(--on-accent); }
  .actions { margin: 0 16px; display: flex; flex-direction: column; gap: 8px; }
  .pill { height: 48px; border-radius: 24px; background: var(--chip); font-size: 14px; font-weight: 700; }
  .pill.danger { background: none; border: 1px solid var(--bad); color: var(--danger-link); }
  .pillbig { border-radius: 24px; height: 48px; font-size: 15px; }
  .linkbox { background: var(--surface-2); border-radius: 8px; padding: 12px; display: flex; flex-direction: column; gap: 8px; }
  .linkbox label, .field label, .lbl { font-size: 13px; font-weight: 600; color: var(--text-2); display: flex; gap: 6px; }
  .linkrow { display: flex; gap: 8px; }
  .linkrow .input { flex: 1; min-width: 0; height: 44px; font-size: 13px; padding: 0 10px; }
  .copy { height: 44px; min-width: 76px; padding: 0 14px; border-radius: 22px; background: var(--accent); color: var(--on-accent); font-size: 13px; font-weight: 700; }
  .ok { margin: 0; font-size: 12px; color: var(--ok); }
  .err { margin: 0; font-size: 12px; color: var(--danger-text); }
  .irow { display: flex; align-items: center; gap: 12px; padding: 8px 8px 8px 16px; }
  .ico { width: 40px; height: 40px; flex: none; border-radius: 8px; background: var(--surface-2); color: var(--accent-text); display: flex; align-items: center; justify-content: center; }
  .rev { height: 44px; padding: 0 12px; border-radius: 22px; background: var(--chip); color: var(--danger-link); font-size: 13px; font-weight: 700; }
  .field { padding: 6px 16px; display: flex; flex-direction: column; gap: 6px; }
  select { height: 44px; border-radius: 6px; border: 1px solid var(--border); background: var(--chip); color: var(--text); padding: 0 12px; font-size: 14px; }
  .two { display: grid; grid-template-columns: 1fr; gap: 0; align-items: start; }
  .two select { width: 84px; flex: none; }
  .usage { margin: 12px 16px 0; display: flex; flex-direction: column; gap: 6px; }
  .swrow { display: flex; align-items: center; justify-content: space-between; min-height: 44px; }
  .swl { font-size: 13px; font-weight: 600; color: var(--text-2); }
  .sw { width: 52px; height: 44px; position: relative; flex: none; }
  .sw::before { content: ""; position: absolute; left: 0; top: 10px; width: 52px; height: 24px; border-radius: 12px; background: var(--chip); border: 1px solid var(--border); }
  .sw.on::before { background: var(--accent); border-color: var(--accent); }
  .knob { position: absolute; top: 13px; left: 4px; width: 18px; height: 18px; border-radius: 50%; background: var(--text); transition: left 0.15s; }
  .sw.on .knob { left: 30px; background: var(--on-accent); }
  @media (prefers-reduced-motion: reduce) { .knob { transition: none; } }
</style>
