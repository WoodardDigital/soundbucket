<script lang="ts">
import type { DriveConnection, DriveFolderCheck, DriveMode } from "@soundbucket/api";
import { onMount } from "svelte";
import { goto } from "$app/navigation";
import { page } from "$app/state";
import { api, type DriveStatusView } from "$lib/api/client";
import { session } from "$lib/auth/session.svelte";
import FolderBrowser from "$lib/drive/FolderBrowser.svelte";
import {
  type GuideStep,
  ownAppGuide,
  QUICK_CONNECT_STEPS,
  SIGN_IN_BROAD_STEPS,
  serviceAccountGuide,
  THIRD_PARTY_ACCESS_URL,
} from "$lib/drive/guides";
import { driveOrApiMessage, WRITE_BLOCKED_TEXT } from "$lib/drive/messages";
import {
  browserAvailable,
  type ConnectMode,
  canLeaveDisclosure,
  checkServiceAccountFile,
  effectiveKind,
  kindOptions,
  type LibraryKindChoice,
  parseOAuthReturn,
  resumeStep,
  serverFileScope,
  validateClientId,
  validateClientSecret,
  validateFolderLink,
  type WizardStep,
} from "$lib/drive/wizard";
import Icon from "$lib/ui/Icon.svelte";

let status = $state<DriveStatusView | null>(null);
let step = $state<WizardStep>(1);
let loading = $state(true);
let busy = $state(false);
let error = $state<string | null>(null);
let notice = $state("");

// step 1
let acknowledged = $state(false);
// step 2
let mode = $state<ConnectMode | null>(null);
// connection (created in step 3 or resumed after an OAuth return)
let conn = $state<DriveConnection | null>(null);
let oauthResult = $state<"denied" | "error" | null>(null);

// 3A fields (the secret is cleared as soon as it is sent)
let clientId = $state("");
let clientSecret = $state("");
let readWrite = $state<"read" | "write">("read");
let clientIdError = $state<string | null>(null);
let clientSecretError = $state<string | null>(null);

// 3B fields
let saText = $state("");
let saError = $state<string | null>(null);
let saFileName = $state("");

// 4 fields
let folderLink = $state("");
/** The folder picked in the browser (its id); the pasted link is used when `pasteLink` is on. */
let chosenFolder = $state<string | null>(null);
let pasteLink = $state(false);
let folderError = $state<string | null>(null);
let folderCheck = $state<DriveFolderCheck | null>(null);
let libName = $state("");
let libKind = $state<LibraryKindChoice>("music");
let sermons = $state(false);
const kinds = $derived(folderCheck ? kindOptions(folderCheck) : kindOptions({}));
const kindNow = $derived(effectiveKind(libKind, folderCheck));
let nameError = $state<string | null>(null);

const guideA = $derived(ownAppGuide(status?.redirectUri ?? ""));
const guideB = serviceAccountGuide();
const hasMode = (m: DriveMode) => status?.modes.includes(m) ?? false;
const canQuick = $derived(hasMode("server") && status?.serverApp?.available === true);
const canOwn = $derived(hasMode("byo"));
const canSA = $derived(hasMode("service_account"));
/**
 * The scope that decides the folder step: the connection's own once it exists (the server's app scope
 * can change after someone connected), else the server app's current one.
 */
const scopeLevel = $derived(conn?.scopeLevel ?? status?.serverApp?.scopeLevel);
const fileScopeServer = $derived(serverFileScope(mode, scopeLevel));
const needsFolder = $derived(!fileScopeServer);
const canBrowse = $derived(
  browserAvailable({
    browse: status?.browse,
    mode,
    serverScopeLevel: scopeLevel,
  }),
);
const showBrowser = $derived(needsFolder && canBrowse && !pasteLink && !folderCheck);
const serverBroad = $derived(scopeLevel !== "file");
const broadScope = $derived(mode === "byo" || (mode === "server" && scopeLevel !== "file"));

const STEP_TITLE: Record<WizardStep, string> = {
  1: "What you're sharing",
  2: "How do you want to connect?",
  3: "Connect",
  4: "Choose the folder",
  5: "Scanning",
};

async function init() {
  loading = true;
  try {
    status = await api.driveStatus();
    const id = page.url.searchParams.get("connection");
    const ret = parseOAuthReturn(page.url.searchParams);
    if (ret.kind === "denied" || ret.kind === "error") {
      oauthResult = ret.kind;
      conn = await api.driveConnection(ret.connectionId).catch(() => null);
      step = 3;
    } else if (id) {
      conn = await api.driveConnection(id);
      mode = conn.mode as ConnectMode;
      acknowledged = true;
      step = resumeStep({ status: conn.status, libraryCount: conn.libraries.length });
      if (ret.kind === "ok") {
        notice = `Connected as ${conn.accountEmail ?? "your Google account"}.`;
        if (mode === "server" && !serverBroad) {
          notice += " We created a folder SoundBucket in your Drive.";
        }
      }
    }
  } catch (err) {
    error = driveOrApiMessage(err);
  } finally {
    loading = false;
  }
}

onMount(init);

function next() {
  error = null;
  if (step === 1 && !canLeaveDisclosure(acknowledged)) return;
  if (step < 5) step = (step + 1) as WizardStep;
}

function back() {
  error = null;
  if (step > 1) step = (step - 1) as WizardStep;
}

function chooseMode(m: ConnectMode) {
  mode = m;
  conn = null;
  error = null;
  step = 3;
}

/** Copy a string; the "Copied" note is announced through the live region. */
async function copy(text: string) {
  try {
    await navigator.clipboard.writeText(text);
    notice = "Copied";
  } catch {
    notice = "Couldn't copy. Select the text and copy it by hand.";
  }
}

function openLink(href: string) {
  // only ever from a tap, with the opener severed (PHASE6-SPEC 6b.3)
  window.open(href, "_blank", "noopener,noreferrer");
}

/** Start the OAuth flow for modes A and C: create (or reuse) the connection, then go to Google. */
async function connectWithGoogle() {
  error = null;
  busy = true;
  try {
    let c = conn;
    if (!c) {
      if (mode === "byo") {
        clientIdError = validateClientId(clientId);
        clientSecretError = validateClientSecret(clientSecret);
        if (clientIdError || clientSecretError) return;
        c = await api.createDriveConnection({
          mode: "byo",
          scopeLevel: readWrite === "write" ? "write" : "read",
          clientId: clientId.trim(),
          clientSecret: clientSecret.trim(),
        });
      } else {
        c = await api.createDriveConnection({ mode: "server" });
      }
      clientSecret = "";
      conn = c;
    }
    const { authUrl } = await api.driveAuthorize(c.id);
    // a navigation from a tap on Connect with Google; never automatic
    window.location.assign(authUrl);
  } catch (err) {
    clientSecret = "";
    error = driveOrApiMessage(err);
  } finally {
    busy = false;
  }
}

async function onKeyFile(e: Event) {
  saError = null;
  const input = e.currentTarget as HTMLInputElement;
  const file = input.files?.[0];
  saText = "";
  saFileName = "";
  if (!file) return;
  const text = await file.text();
  const result = checkServiceAccountFile({ size: file.size, text });
  if (!result.ok) {
    saError = result.error;
    return;
  }
  saText = text;
  saFileName = file.name;
}

/** Mode B: send the key once, keep only the resulting connection, drop the key text. */
async function createServiceAccount() {
  error = null;
  if (!saText) {
    saError = "Choose the .json key file first.";
    return;
  }
  busy = true;
  try {
    const key = saText;
    saText = "";
    saFileName = "";
    conn = await api.createDriveConnection({
      mode: "service_account",
      serviceAccountKey: key,
    });
  } catch (err) {
    error = driveOrApiMessage(err);
  } finally {
    busy = false;
  }
}

async function checkFolder() {
  error = null;
  folderCheck = null;
  folderError = validateFolderLink(folderLink);
  if (folderError || !conn) return;
  busy = true;
  try {
    folderCheck = await api.driveCheckFolder(conn.id, folderLink.trim());
  } catch (err) {
    folderError = driveOrApiMessage(err);
  } finally {
    busy = false;
  }
}

/** A folder tapped in the browser: run the same check as a pasted link, then show its result. */
async function chooseBrowsed(folder: { id: string; name: string }) {
  error = null;
  folderError = null;
  folderCheck = null;
  if (!conn) return;
  busy = true;
  try {
    folderCheck = await api.driveCheckFolder(conn.id, folder.id);
    chosenFolder = folder.id;
  } catch (err) {
    error = driveOrApiMessage(err);
  } finally {
    busy = false;
  }
}

function pickAnother() {
  folderCheck = null;
  chosenFolder = null;
  folderError = null;
  error = null;
}

function togglePaste() {
  pasteLink = !pasteLink;
  pickAnother();
}

function validateName(): boolean {
  const n = libName.trim();
  nameError =
    n.length >= 1 && n.length <= 100 ? null : "Give the library a name (1 to 100 characters).";
  return nameError === null;
}

/** Create the library, then start a scan. Modes A and B pass the checked folder; C uses the app folder. */
async function createLibrary() {
  error = null;
  if (!conn || !validateName()) return;
  if (needsFolder && !folderCheck) {
    folderError = "Check the folder first.";
    return;
  }
  busy = true;
  try {
    const folder = chosenFolder && !pasteLink ? chosenFolder : folderLink.trim();
    const source = needsFolder
      ? { type: "gdrive" as const, connectionId: conn.id, folder }
      : { type: "gdrive" as const, connectionId: conn.id };
    const { library } = await api.createUserLibrary({
      name: libName.trim(),
      kind: kindNow,
      ...(kindNow === "book" && sermons ? { bookLayout: "sermons" as const } : {}),
      source,
    });
    await api.scanLibrary(library.id).catch(() => null);
    step = 5;
    notice = `Library ${library.name} created. Scanning has started.`;
    libraryId = library.id;
  } catch (err) {
    error = driveOrApiMessage(err);
  } finally {
    busy = false;
  }
}

let libraryId = $state<string | null>(null);

async function startOver() {
  mode = null;
  conn = null;
  oauthResult = null;
  folderCheck = null;
  chosenFolder = null;
  error = null;
  step = 2;
  await goto("/library/drive/connect", { replaceState: true });
}

async function refreshMe() {
  await session.refreshMe().catch(() => undefined);
}
</script>

<svelte:head><title>Connect Google Drive · SoundBucket</title></svelte:head>

<div class="wrap">
  <header>
    {#if step > 1 && step < 5}
      <button class="back" aria-label="Previous step" onclick={back}><Icon name="back" /></button>
    {:else}
      <a href="/library/drive" class="back" aria-label="Back to Google Drive"><Icon name="back" /></a>
    {/if}
    <div>
      <p class="kicker">Step {step} of 5</p>
      <h1 class="page-title">{STEP_TITLE[step]}</h1>
    </div>
  </header>

  <!-- live region: notices such as "Copied" and "Connected as …" -->
  <p class="sr-live" aria-live="polite">{notice}</p>
  {#if notice && step !== 5}<p class="note ok">{notice}</p>{/if}
  {#if error}<p class="err" role="alert">{error}</p>{/if}

  {#if loading}
    <p class="note" role="status">Loading…</p>
  {:else if !status?.enabled || !status.canConnect}
    <section class="panel">
      <p>An administrator has not enabled Google Drive for your account.</p>
      <a class="btn-secondary" href="/library/drive">Back to Google Drive</a>
    </section>
  {:else if step === 1}
    <section class="blk" aria-labelledby="disc-h">
      <h2 id="disc-h" class="h2">Before you connect</h2>
      <ul class="bullets">
        <li>SoundBucket will read the folder you choose, and can add files to it if you allow uploads. Files stay in your Google Drive and use your Google storage, not this server's.</li>
        <li>Audio is streamed through this server when you play it.</li>
        <li class="warn-li">
          <strong>Server admins can see, scan and play every Drive library on this server, and whoever hosts this server controls the key that protects your Google credentials. Connect only to a server you trust. You can disconnect here, and revoke access any time at Google Account → Security → Third-party access.</strong>
        </li>
        <li>
          For your own Google app, or a broad permission from the server's app: "This permission is for your whole Drive. SoundBucket only reads the folder you choose, but Google's permission cannot be limited to one folder." For a service account: "The service account can only see what you share with it."
        </li>
      </ul>
      <label class="check">
        <input type="checkbox" bind:checked={acknowledged} />
        <span>I understand</span>
      </label>
      <button class="btn-primary big" disabled={!acknowledged} onclick={next}>Continue</button>
    </section>
  {:else if step === 2}
    <section aria-label="Ways to connect">
      <p class="intro">Choose the way that suits you. You can add another one later.</p>
      <div class="modes">
        {#if canQuick}
          <button class="mode primary" onclick={() => chooseMode("server")}>
            <span class="mt">Sign in with Google</span>
            {#if serverBroad}
              <span class="ms">
                Sign in and pick any folder in your Google Drive. Google will show a "Google hasn't verified this app" screen once: click Advanced, then Go to SoundBucket.
              </span>
            {:else}
              <span class="ms">
                One click with Google. SoundBucket creates a folder named SoundBucket in your Drive; put your audio in it through SoundBucket's Upload. Files you add in the Drive website are not visible to SoundBucket unless you choose them.
              </span>
            {/if}
          </button>
        {/if}
        {#if canOwn}
          <button class="mode" onclick={() => chooseMode("byo")}>
            <span class="mt">Use your own Google app (advanced)</span>
            <span class="ms">Most flexible. You create a free Google Cloud app (about 10 minutes). Can read any folder in your Drive and upload.</span>
          </button>
        {/if}
        {#if canSA}
          <button class="mode" onclick={() => chooseMode("service_account")}>
            <span class="mt">Share a folder with a service account (advanced)</span>
            <span class="ms">No Google sign-in. You share a folder with a robot account. Uploads only work in a Google Workspace Shared Drive.</span>
          </button>
        {/if}
      </div>
      {#if !canQuick && !canOwn && !canSA}
        <p class="note">This server has no way to connect Google Drive yet. Ask an administrator.</p>
      {/if}
    </section>
  {:else if step === 3 && oauthResult}
    <section class="panel" role="alert">
      <p>
        {oauthResult === "denied"
          ? "You didn't allow SoundBucket to use Google Drive, so nothing was connected."
          : "Google Drive couldn't finish connecting. Nothing was connected. Try again."}
      </p>
      <button class="btn-primary big" onclick={startOver}>Try again</button>
    </section>
  {:else if step === 3 && mode === "byo"}
    <section aria-labelledby="g-a">
      <h2 id="g-a" class="h2">Create your Google app</h2>
      <div class="pin" role="note">
        <strong>Publish the app: set Publishing status to <em>In production</em>.</strong>
        In Testing mode Google deletes the connection every 7 days and SoundBucket will ask you to reconnect weekly.
      </div>
      <ol class="steps">
        {#each guideA.steps as s, i (i)}
          {@render stepItem(s)}
        {/each}
      </ol>
      <div class="pin" role="note">
        <strong>Reminder:</strong> {guideA.warning}
      </div>

      <form class="form" onsubmit={(e) => { e.preventDefault(); void connectWithGoogle(); }}>
        <div class="field">
          <label for="cid">Client ID</label>
          <input
            id="cid"
            type="text"
            autocomplete="off"
            autocapitalize="off"
            spellcheck="false"
            bind:value={clientId}
            aria-invalid={clientIdError ? "true" : undefined}
            aria-describedby={clientIdError ? "cid-err" : undefined}
          />
          {#if clientIdError}<span id="cid-err" class="err">{clientIdError}</span>{/if}
        </div>
        <div class="field">
          <label for="csec">Client secret</label>
          <input
            id="csec"
            type="password"
            autocomplete="off"
            spellcheck="false"
            bind:value={clientSecret}
            aria-invalid={clientSecretError ? "true" : undefined}
            aria-describedby={clientSecretError ? "csec-err" : "csec-help"}
          />
          <span id="csec-help" class="sub">Shown once here. It is sent to the server and never displayed again.</span>
          {#if clientSecretError}<span id="csec-err" class="err">{clientSecretError}</span>{/if}
        </div>
        <fieldset class="field">
          <legend>Access</legend>
          <label class="check"><input type="radio" name="rw" value="read" bind:group={readWrite} /> <span>Read only (play). Matches the <code>drive.readonly</code> scope.</span></label>
          <label class="check"><input type="radio" name="rw" value="write" bind:group={readWrite} /> <span>Read and upload. Matches the full <code>drive</code> scope. This lets SoundBucket change your Drive.</span></label>
        </fieldset>
        <button class="btn-primary big" type="submit" disabled={busy}>Connect with Google</button>
      </form>
      <p class="sub">Google will say it hasn't verified this app. That is expected for your own app.</p>
      <p class="sub">Revoke access any time at <button class="linkish" onclick={() => openLink(THIRD_PARTY_ACCESS_URL)}>Google Account → Security → Third-party access</button>.</p>
    </section>
  {:else if step === 3 && mode === "service_account"}
    <section aria-labelledby="g-b">
      <h2 id="g-b" class="h2">Share a folder with a service account</h2>
      <div class="pin" role="note"><strong>{guideB.warning}</strong></div>
      <ol class="steps">
        {#each guideB.steps as s, i (i)}
          {@render stepItem(s)}
        {/each}
      </ol>
      {#if conn?.saEmail}
        <p class="sub">Service account email: <code>{conn.saEmail}</code></p>
      {/if}
      {#if !conn}
        <div class="field">
          <label for="sa-file">Service account key (.json)</label>
          <input id="sa-file" type="file" accept=".json,application/json" onchange={onKeyFile}
            aria-describedby={saError ? "sa-err" : undefined} />
          {#if saFileName}<span class="sub">Chosen: {saFileName}</span>{/if}
          {#if saError}<span id="sa-err" class="err">{saError}</span>{/if}
        </div>
        <button class="btn-primary big" disabled={busy || !saText} onclick={createServiceAccount}>Use this key</button>
      {:else}
        <p class="ok-line"><Icon name="check-circle" size={18} /> The service account is saved. Next, choose the folder.</p>
        <button class="btn-primary big" onclick={() => { step = 4; }}>Continue</button>
      {/if}
    </section>
  {:else if step === 3 && mode === "server"}
    <section aria-labelledby="g-c">
      <h2 id="g-c" class="h2">Sign in with Google</h2>
      <ol class="steps">
        {#each (serverBroad ? SIGN_IN_BROAD_STEPS : QUICK_CONNECT_STEPS) as s, i (i)}
          {@render stepItem(s)}
        {/each}
      </ol>
      {#if broadScope}
        <p class="pin" role="note">This permission is for your whole Drive. SoundBucket only reads the folder you choose, but Google's permission cannot be limited to one folder.</p>
      {/if}
      <button class="btn-primary big" disabled={busy} onclick={connectWithGoogle}>{serverBroad ? "Sign in with Google" : "Connect Google Drive"}</button>
    </section>
  {:else if step === 4}
    <section aria-labelledby="s4">
      <h2 id="s4" class="h2">Your library</h2>
      {#if needsFolder}
        {#if showBrowser && conn}
          <p class="intro">Open the folder that holds your audio, then choose it.</p>
          <FolderBrowser connectionId={conn.id} {mode} onchoose={chooseBrowsed} />
        {:else if !folderCheck && (pasteLink || !canBrowse)}
          <form class="form" onsubmit={(e) => { e.preventDefault(); void checkFolder(); }}>
            <div class="field">
              <label for="folder">Folder link</label>
              <input id="folder" type="url" inputmode="url" autocomplete="off" bind:value={folderLink}
                aria-describedby={folderError ? "folder-err" : "folder-help"} />
              <span id="folder-help" class="sub">Open the folder in Google Drive and copy the address from the browser bar.</span>
              {#if folderError}<span id="folder-err" class="err">{folderError}</span>{/if}
            </div>
            <button class="btn-secondary big" type="submit" disabled={busy}>Check folder</button>
          </form>
        {/if}
        {#if busy && !folderCheck}<p class="note" role="status">Checking the folder…</p>{/if}
        {#if folderCheck}
          <div class="panel" role="status">
            <p>Folder <strong>{folderCheck.name}</strong> in {folderCheck.driveType === "shared" ? "a Shared Drive" : "My Drive"}.</p>
            {#if folderCheck.writable}
              <p>You can play from it, and uploads will work.</p>
            {:else}
              <p>You can play from it. Uploads are off: {folderCheck.writeBlockedReason ? WRITE_BLOCKED_TEXT[folderCheck.writeBlockedReason] : "they aren't available here."}</p>
            {/if}
            <button type="button" class="linkish" onclick={pickAnother}>Choose a different folder</button>
          </div>
        {/if}
        {#if canBrowse && !folderCheck}
          <button type="button" class="linkish" onclick={togglePaste}>
            {pasteLink ? "Browse my folders instead" : "Paste a folder link instead"}
          </button>
        {/if}
      {:else}
        <p class="intro">SoundBucket uses the folder it created in your Drive.</p>
      {/if}

      {#if !needsFolder || folderCheck}
      <form class="form" onsubmit={(e) => { e.preventDefault(); void createLibrary(); }}>
        <div class="field">
          <label for="lname">Library name</label>
          <input id="lname" type="text" maxlength="100" bind:value={libName}
            aria-describedby={nameError ? "lname-err" : undefined} />
          {#if nameError}<span id="lname-err" class="err">{nameError}</span>{/if}
        </div>
        <fieldset class="field">
          <legend>What is in it?</legend>
          {#each kinds as k (k.value)}
            <label class="check" class:off={k.disabled}>
              <input type="radio" name="kind" value={k.value} bind:group={libKind}
                disabled={k.disabled} aria-describedby={k.reason || k.help ? `kind-${k.value}-note` : undefined} />
              <span>{k.label}</span>
            </label>
            {#if k.disabled && k.reason}
              <p id="kind-{k.value}-note" class="kindnote">{k.reason}</p>
            {:else if k.help && kindNow === k.value}
              <p id="kind-{k.value}-note" class="kindnote">{k.help}</p>
            {/if}
          {/each}
        </fieldset>
        {#if kindNow === "book"}
          <div class="field">
            <label class="check">
              <input type="checkbox" bind:checked={sermons} aria-describedby="sermons-help" />
              <span>Sermons</span>
            </label>
            <p id="sermons-help" class="kindnote">Each file is its own book. Top folders are preachers.</p>
          </div>
        {/if}
        <button class="btn-primary big" type="submit" disabled={busy || (needsFolder && !folderCheck)}>
          Create library
        </button>
      </form>
      {/if}
    </section>
  {:else if step === 5}
    <section class="panel" aria-labelledby="s5">
      <h2 id="s5" class="h2">Scanning</h2>
      <p>SoundBucket is reading your folder. This can take a few minutes for a large one.</p>
      {#if libraryId}
        <a class="btn-primary big" href={`/library/drive/${encodeURIComponent(libraryId)}`} onclick={refreshMe}>Open the library</a>
      {/if}
    </section>
  {/if}
</div>

{#snippet stepItem(s: GuideStep)}
  <li class="step">
    <span class="stext">{s.text}</span>
    {#if s.copy}
      <span class="copyrow">
        <code class="copyval">{s.copy}</code>
        <button class="btn-secondary small" onclick={() => copy(s.copy ?? "")}>Copy</button>
      </span>
    {/if}
    {#if s.open}
      <button class="btn-secondary small" onclick={() => openLink(s.open?.href ?? "")}>{s.open.label}</button>
    {/if}
  </li>
{/snippet}

<style>
  .wrap { padding: 12px 0 32px; max-width: var(--col); margin: 0 auto; }
  header { display: flex; align-items: center; gap: 8px; padding: 0 16px; }
  .back { width: 44px; height: 44px; display: flex; align-items: center; justify-content: center; color: var(--muted); }
  .kicker { font-size: 12px; color: var(--muted); }
  .intro, .note { margin: 12px 16px 0; font-size: 13px; line-height: 1.5; color: var(--muted); }
  .note.ok, .ok-line { color: var(--text-2); }
  .err { display: block; margin: 8px 16px 0; color: var(--danger); font-size: 13px; }
  .sr-live { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); }
  .blk, section { margin: 16px; }
  .h2 { margin: 16px 0 8px; font-family: var(--font-display); font-size: 17px; font-weight: 700; }
  .bullets { padding-left: 18px; font-size: 14px; line-height: 1.55; color: var(--text-2); display: flex; flex-direction: column; gap: 10px; }
  .warn-li { color: var(--text); }
  .check { display: flex; align-items: flex-start; gap: 10px; min-height: 44px; padding: 8px 0; font-size: 14px; }
  .check.off { color: var(--text-2); }
  .kindnote { margin: 0 0 6px 32px; font-size: 13px; line-height: 1.45; color: var(--text-2); }
  .check input { width: 22px; height: 22px; margin-top: 2px; flex: none; }
  .big { width: 100%; min-height: 48px; margin-top: 12px; }
  .small { min-height: 44px; padding: 0 12px; }
  .panel { padding: 16px; border-radius: 12px; background: var(--surface-2); }
  .panel p { font-size: 14px; line-height: 1.5; margin-bottom: 8px; }
  .modes { display: flex; flex-direction: column; gap: 10px; }
  .mode { display: flex; flex-direction: column; gap: 4px; align-items: flex-start; text-align: left; min-height: 44px; padding: 14px; border-radius: 12px; background: var(--surface-2); color: var(--text); }
  .mode.primary { background: var(--accent); color: var(--on-accent); }
  .mode.primary .ms { color: var(--on-accent); }
  .mt { font-weight: 600; font-size: 15px; }
  .ms { font-size: 13px; line-height: 1.5; color: var(--muted); }
  .pin { margin: 12px 0; padding: 12px; border-left: 4px solid var(--warn); background: var(--surface-2); font-size: 13px; line-height: 1.5; }
  .steps { padding-left: 22px; display: flex; flex-direction: column; gap: 12px; }
  .step { font-size: 14px; line-height: 1.5; }
  .stext { display: block; }
  .copyrow { display: flex; align-items: center; gap: 8px; margin-top: 6px; flex-wrap: wrap; }
  .copyval { font-size: 12px; overflow-wrap: anywhere; padding: 6px 8px; background: var(--surface-2); border-radius: 6px; }
  .step > .btn-secondary { margin-top: 6px; }
  .form { display: flex; flex-direction: column; gap: 12px; margin-top: 12px; }
  .field { display: flex; flex-direction: column; gap: 6px; border: 0; padding: 0; min-width: 0; }
  .field label, .field legend { font-size: 13px; font-weight: 600; color: var(--text-2); }
  .field input[type="text"], .field input[type="password"], .field input[type="url"] { min-height: 44px; padding: 0 12px; border-radius: 8px; background: var(--surface-2); color: var(--text); border: 1px solid var(--border); font-size: 16px; }
  .linkish { color: var(--accent-text); text-decoration: underline; min-height: 44px; }
  code { font-size: 12px; overflow-wrap: anywhere; }
  :focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
</style>
