<script lang="ts">
import type { UploadedGroup, UploadHints, UploadSession } from "@soundbucket/api";
import { onMount, tick, untrack } from "svelte";
import { api } from "$lib/api/client";
import { errorMessage, READ_ONLY_TEXT } from "$lib/api/messages";
import { session } from "$lib/auth/session.svelte";
import { uploadReasonAction, uploadReasonText } from "$lib/drive/messages";
import { timeAgo } from "$lib/format";
import Icon from "$lib/ui/Icon.svelte";
import QuotaBar from "$lib/ui/QuotaBar.svelte";
import Sheet from "$lib/ui/Sheet.svelte";
import { toast } from "$lib/ui/toast.svelte";
import { compactBytes, freeBytes, quotaSummary } from "$lib/upload/format";
import NewLibrarySheet from "$lib/upload/NewLibrarySheet.svelte";
import { type BatchView, type FileView, uploads } from "$lib/upload/queue.svelte";
import { matchFiles, needsBytes } from "$lib/upload/resume";
import { acceptFor, isCover, type Kind, validateFiles } from "$lib/upload/validate";

const NEW = "__new";
const KIND_NAME = { book: "audiobooks", sermon: "sermons", music: "music" } as const;
const KIND_HINT = {
  sermon: "Sermons: each file is its own sermon.",
  book: "Audiobooks: one book per upload.",
  music: "Music: songs are filed by their tags.",
};

const libs = $derived(session.uploadLibraries.filter((l) => l.kind !== "podcast"));
const info = $derived(session.uploadsInfo);
const quota = $derived(session.me?.quota ?? null);
const canCreate = $derived(session.canCreateLibraries);
const off = $derived<"read_only" | "disabled" | null>(
  uploads.stopped === "read_only" ? "read_only" : session.uploadsOff,
);
const offline = $derived(session.offline);

let libId = $state("");
let newOpen = $state(false);
$effect(() => {
  if (libId !== NEW && !libs.some((l) => l.id === libId)) libId = libs[0]?.id ?? "";
});
const lib = $derived(libs.find((l) => l.id === libId) ?? null);
// A sermons library takes the audiobook upload rules (audio files, one entry per file).
const kind = $derived<Kind>(lib?.kind === "music" ? "music" : "book");
const libKind = $derived<"book" | "music" | "sermon">(
  lib?.kind === "music" ? "music" : lib?.kind === "sermon" ? "sermon" : "book",
);

const unlimited = $derived(quota?.unlimited === true);
const allowance = $derived(unlimited || !quota ? null : (quota.maxStorageBytes ?? 0));
const noAllowance = $derived(allowance === 0);
const overLimit = $derived(allowance !== null && (quota?.usedBytes ?? 0) > allowance);
const freeNow = $derived(allowance === null ? null : freeBytes(quota?.usedBytes ?? 0, allowance));

// ---- choosing files and the details form -------------------------------------------------------

let chosen = $state<File[]>([]);
let hints = $state({
  title: "",
  author: "",
  series: "",
  sequence: "",
  narrator: "",
  year: "",
  artist: "",
  album: "",
});
let starting = $state(false);
let startError = $state<string | null>(null);

const validation = $derived(
  validateFiles(kind, chosen, {
    maxFileBytes: info?.maxFileBytes ?? Number.MAX_SAFE_INTEGER,
    maxFiles: info?.maxFiles ?? 500,
    allowanceBytes: freeNow,
  }),
);
const firstErrorIdx = $derived(validation.perFile.findIndex((p) => p !== null));
/** Drive libraries (6b.5): no SoundBucket quota, and a reason panel when the Drive side blocks uploads. */
const driveLib = $derived(lib?.storageType === "gdrive");
const driveBlocked = $derived(driveLib && lib?.uploads?.available === false);
const driveReason = $derived(lib?.uploads?.reason ?? null);

const controlsOff = $derived(offline || noAllowance || !lib || driveBlocked);

function stripExt(name: string): string {
  return name.replace(/\.[^.]+$/, "");
}
function guessTitle(files: File[]): string {
  const first = files.find((f) => !isCover(f.name));
  if (!first) return "";
  return stripExt(first.name)
    .replace(/^\s*\d+\s*[-_. )]+\s*/, "")
    .trim();
}

async function pick(files: File[]): Promise<void> {
  if (files.length === 0 || controlsOff) return;
  chosen = files;
  startError = null;
  hints = {
    title: kind === "book" ? guessTitle(files) : "",
    author: "",
    series: "",
    sequence: "",
    narrator: "",
    year: "",
    artist: "",
    album: "",
  };
  await tick();
  if (firstErrorIdx >= 0) document.getElementById("first-upload-error")?.focus();
}

function onChoose(e: Event): void {
  const input = e.currentTarget as HTMLInputElement;
  const files = [...(input.files ?? [])];
  input.value = "";
  void pick(files);
}
function onDrop(e: DragEvent): void {
  e.preventDefault();
  void pick([...(e.dataTransfer?.files ?? [])]);
}
function dropChosen(i: number): void {
  chosen = chosen.filter((_, n) => n !== i);
}

function buildHints(): UploadHints {
  const keys: (keyof typeof hints)[] =
    kind === "book"
      ? ["title", "author", "series", "sequence", "narrator", "year"]
      : ["artist", "album"];
  const out: UploadHints = {};
  for (const k of keys) {
    const v = hints[k].trim();
    if (v) out[k] = v;
  }
  return out;
}

async function startUpload(e: SubmitEvent): Promise<void> {
  e.preventDefault();
  if (!lib || !validation.ok || starting) return;
  starting = true;
  startError = null;
  const h = buildHints();
  const firstAudio = chosen.find((f) => !isCover(f.name));
  const label =
    kind === "music"
      ? "Music"
      : (h.title ?? (firstAudio ? stripExt(firstAudio.name) : "Audiobook"));
  const r = await uploads.start({
    library: { id: lib.id, name: lib.name, kind: libKind },
    files: chosen,
    hints: h,
    label,
  });
  starting = false;
  if (r.ok) {
    chosen = [];
    return;
  }
  startError = r.message;
  if (
    ["storage_read_only", "uploads_disabled", "quota_exceeded", "upload_forbidden"].includes(r.code)
  ) {
    void session.refreshMe();
  }
}

function onLibChange(e: Event): void {
  const sel = e.currentTarget as HTMLSelectElement;
  if (sel.value === NEW) {
    sel.value = libId;
    newOpen = true;
    return;
  }
  libId = sel.value;
  chosen = [];
}

// ---- resume ---------------------------------------------------------------------------------------

let open = $state<UploadSession[]>([]);
let resumeNote = $state<Record<string, string>>({});

function libOf(id: string) {
  return (session.me?.libraries ?? []).find((l) => l.id === id);
}
function sessionLabel(s: UploadSession): string {
  const l = libOf(s.libraryId);
  if (l?.kind === "music") return "Music";
  const firstAudio = s.files.find((f) => f.kind === "audio");
  return s.hints.title || (firstAudio ? stripExt(firstAudio.name) : "Audiobook");
}
const resumable = $derived(
  open.filter((s) => !uploads.batch(s.id) && s.files.some(needsBytes) && libOf(s.libraryId)),
);
function chunksSent(s: UploadSession): string {
  let sent = 0;
  let total = 0;
  for (const f of s.files) {
    if (!needsBytes(f)) continue;
    total += f.chunkCount;
    sent += f.receivedParts?.length ?? 0;
  }
  return `${sent} of ${total} chunks sent`;
}

async function loadOpen(): Promise<void> {
  if (off || offline) return;
  try {
    const r = await api.uploads("all", 20);
    open = r.uploads.filter((s) => s.status === "open");
    for (const s of r.uploads) {
      const l = libOf(s.libraryId);
      if (s.status === "completing" && l && l.kind !== "podcast") {
        uploads.follow(s, { id: l.id, name: l.name, kind: l.kind }, sessionLabel(s));
      }
    }
  } catch {
    // the queue still shows what the manager knows
  }
}

async function chooseAgain(s: UploadSession, e: Event): Promise<void> {
  const input = e.currentTarget as HTMLInputElement;
  const files = [...(input.files ?? [])];
  input.value = "";
  const l = libOf(s.libraryId);
  if (!l || l.kind === "podcast" || files.length === 0) return;
  const m = matchFiles(s, files);
  const r = await uploads.resumeSession(
    s.id,
    files,
    { id: l.id, name: l.name, kind: l.kind },
    sessionLabel(s),
  );
  if (!r.ok) {
    resumeNote[s.id] = r.message;
    return;
  }
  open = open.filter((x) => x.id !== s.id);
  if (m.unmatched.length > 0) {
    toast.show(`Ignored, not part of that upload: ${m.unmatched.map((f) => f.name).join(", ")}`, {
      ms: 6000,
    });
  }
}

async function discardOpen(s: UploadSession): Promise<void> {
  try {
    await api.abortUpload(s.id);
    open = open.filter((x) => x.id !== s.id);
    void session.refreshMe();
  } catch (err) {
    resumeNote[s.id] = errorMessage(err);
  }
}

// ---- queue --------------------------------------------------------------------------------------

function visibleFiles(b: BatchView): FileView[] {
  return b.files.filter((f) => !f.hidden);
}
const shownBatches = $derived(uploads.batches.filter((b) => visibleFiles(b).length > 0));

function groupStatus(b: BatchView): string {
  if (b.error) return b.error;
  const stuck = visibleFiles(b).some((f) => f.phase === "failed");
  switch (b.phase) {
    case "creating":
      return "Starting";
    case "uploading":
      if (uploads.paused === "offline") return "Paused, waiting for a connection";
      if (uploads.paused === "auth") return "Paused, sign in to continue";
      return stuck ? "Needs attention" : "Uploading";
    case "completing":
      return "Checking files";
    case "complete":
      return b.scan === "pending" || b.scan === "running" ? "Scanning the library" : "Done";
    case "partial":
      return "Some files weren't added";
    case "failed":
      return "Nothing was added";
    case "aborted":
      return "Cancelled";
    case "expired":
      return "Expired";
  }
}

function fileMeta(f: FileView): string {
  switch (f.phase) {
    case "waiting":
      return "Waiting";
    case "uploading":
      return `Chunk ${Math.min(f.chunkCount, f.partsDone + 1)} of ${f.chunkCount} · ${compactBytes(f.bytesSent)} of ${compactBytes(f.size)}`;
    case "checking":
      return "Verifying";
    case "added":
      return "Added";
    case "failed":
      return f.error ?? "Failed";
    case "cancelled":
      return "Cancelled";
    case "skipped":
      return "Not chosen again, so it is skipped";
  }
}
function pct(f: FileView): number {
  if (f.phase === "added" || f.phase === "checking") return 100;
  return f.size > 0 ? Math.round((f.bytesSent / f.size) * 100) : 0;
}
function openHref(b: BatchView, f: FileView): string | null {
  if (!f.itemId || f.phase !== "added") return null;
  if (b.libraryKind === "music") return `/music/albums/${encodeURIComponent(f.itemId)}`;
  if (b.libraryKind === "sermon") return `/sermons/${encodeURIComponent(f.itemId)}`;
  return `/books/${encodeURIComponent(f.itemId)}`;
}
function colour(f: FileView): string {
  if (f.phase === "failed") return "var(--danger-text)";
  if (f.phase === "added") return "var(--ok)";
  return "var(--accent)";
}

// ---- your uploads ---------------------------------------------------------------------------------

let groups = $state<UploadedGroup[]>([]);
let groupsError = $state<string | null>(null);
let confirm = $state<UploadedGroup | null>(null);
let removing = $state(false);
let removeError = $state<string | null>(null);

function folderLabel(g: UploadedGroup): string {
  const parts = g.folder.split("/").filter(Boolean);
  return parts.length > 0 ? parts.join(" / ") : g.title;
}

async function loadGroups(): Promise<void> {
  if (off || offline) return;
  try {
    groups = (await api.uploaded(50, 0)).groups;
    groupsError = null;
  } catch (err) {
    groupsError = errorMessage(err);
  }
}

async function remove(): Promise<void> {
  const g = confirm;
  if (!g || removing) return;
  removing = true;
  removeError = null;
  try {
    const r = await api.deleteUploadedGroup(g.id);
    confirm = null;
    groups = groups.filter((x) => x.id !== g.id);
    toast.show(
      r.failed.length > 0
        ? "Some files couldn't be removed."
        : `Removed. Freed ${compactBytes(r.freedBytes)}.`,
    );
    void session.refreshMe();
  } catch (err) {
    removeError = errorMessage(err);
  } finally {
    removing = false;
  }
}

onMount(() => {
  void session.refreshMe().then(() => {
    void loadOpen();
    void loadGroups();
  });
});
let lastTick = uploads.finishedTick;
$effect(() => {
  const t = uploads.finishedTick;
  if (t !== lastTick) {
    lastTick = t;
    untrack(() => void loadGroups());
  }
});
</script>

<svelte:head><title>Upload · SoundBucket</title></svelte:head>

<div class="page">
<div class="top">
  <a href="/library" class="back" aria-label="Back to Library"><Icon name="back" /></a>
  <h1>Upload</h1>
</div>

{#if off}
  <section class="panel" aria-labelledby="off-title">
    <span class="pico"><Icon name="lock" size={24} /></span>
    <h2 id="off-title">Uploads are turned off.</h2>
    <p>
      {off === "read_only"
        ? "This server's storage is read-only."
        : "An admin has turned uploads off."}
    </p>
    <a class="btn-secondary back-link" href="/library">Back to Library</a>
  </section>
{:else}
  {#if offline}
    <div class="banner" role="status"><Icon name="wifi" size={18} />You're offline. Uploads need a connection.</div>
  {/if}

  {#if libs.length === 0}
    <section class="panel">
      <h2>No libraries to upload to</h2>
      <p>You can upload to libraries where an admin has allowed it.</p>
      {#if canCreate}
        <button class="btn-primary big" disabled={offline} onclick={() => (newOpen = true)}>New library</button>
      {:else if info?.createUnavailableReason === "no_allowance"}
        <p class="sub">You don't have storage allowance yet. Ask an admin.</p>
      {/if}
    </section>
  {:else}
    <div class="blk">
      <label for="up-lib">Upload to library</label>
      <select id="up-lib" value={libId} onchange={onLibChange}>
        {#each libs as l (l.id)}
          <option value={l.id}>{l.name} ({KIND_NAME[l.kind as keyof typeof KIND_NAME]}){l.storageType === "gdrive" ? " · Google Drive" : ""}</option>
        {/each}
        {#if canCreate}<option value={NEW}>New library…</option>{/if}
      </select>
      {#if lib}<span class="sub">{KIND_HINT[libKind]}</span>{/if}
      {#if session.isAdmin && lib}<span class="sub">Admins can upload to any library.</span>{/if}
      {#if driveLib}
        <span class="sub">Saves to your Google Drive (uses your Google storage)</span>
      {:else if quota}
        {#if unlimited}
          <span class="sub">No storage limit</span>
        {:else if noAllowance}
          <span class="warn" role="status">You don't have storage allowance yet. Ask an admin.</span>
        {:else}
          <QuotaBar used={quota.usedBytes} max={allowance} showFree />
          {#if overLimit}<span class="warn" role="status">Over your limit. New uploads are blocked.</span>{/if}
          {#if (quota.maxLibraries ?? 0) > 0}<span class="sub">{quotaSummary(quota)}</span>{/if}
        {/if}
      {/if}
    </div>

    {#if driveBlocked}
      <section class="panel" role="status" aria-label="Why uploads are off">
        <p>{uploadReasonText(driveReason)}</p>
        {#if uploadReasonAction(driveReason) === "reconnect"}
          <a class="pill accent" href={`/library/drive/${encodeURIComponent(libId)}`}>Reconnect</a>
        {:else if uploadReasonAction(driveReason) === "shared_drive"}
          <a class="pill" href="/library/drive/connect">Use a Shared Drive: how</a>
        {/if}
      </section>
    {/if}

    {#if resumable.length > 0}
      <h2 class="h2">Unfinished upload</h2>
      {#each resumable as s (s.id)}
        <div class="card">
          <span class="grow">
            <span class="nm">Unfinished upload · {sessionLabel(s)} · {chunksSent(s)}</span>
            <span class="sub">Choose the same files again and the upload continues where it stopped.</span>
            {#if resumeNote[s.id]}<span class="warn" role="alert">{resumeNote[s.id]}</span>{/if}
          </span>
          <span class="btnrow">
            <label class="pill accent" class:disabled={offline}>
              Choose the files again
              <input
                type="file"
                multiple
                disabled={offline}
                aria-label={`Choose the files again: ${sessionLabel(s)}`}
                onchange={(e) => chooseAgain(s, e)}
              />
            </label>
            <button class="pill" onclick={() => discardOpen(s)}>Discard</button>
          </span>
        </div>
      {/each}
    {/if}

    {#if chosen.length === 0}
      <!-- svelte-ignore a11y_no_static_element_interactions -->
      <div
        class="drop"
        class:dim={controlsOff}
        ondragover={(e) => e.preventDefault()}
        ondrop={onDrop}
      >
        <span class="dico"><Icon name="upload" size={32} /></span>
        <span class="dt">Drop audio files here</span>
        <label class="choose" class:disabled={controlsOff}>
          Choose files
          <input
            type="file"
            multiple
            accept={acceptFor(kind)}
            disabled={controlsOff}
            aria-label="Choose files to upload"
            onchange={onChoose}
          />
        </label>
        <span class="sub">
          Large files are sent in chunks of {info ? Math.max(1, Math.round(info.chunkBytes / 1_048_576)) : 50} MB, so they get through Cloudflare.
        </span>
      </div>
    {:else}
      <form class="details" onsubmit={startUpload}>
        <h2 class="h2 flush">Details</h2>
        {#if kind === "book"}
          <p class="sub">
            One audiobook per upload. Choose all its parts together. A cover image named cover is used as its cover.
          </p>
          <div class="field"><label for="h-title">Title</label>
            <input id="h-title" class="input" bind:value={hints.title} maxlength="200" /></div>
          <div class="field"><label for="h-author">Author</label>
            <input id="h-author" class="input" bind:value={hints.author} maxlength="200" /></div>
          <div class="two">
            <div class="field"><label for="h-series">Series</label>
              <input id="h-series" class="input" bind:value={hints.series} maxlength="200" /></div>
            <div class="field"><label for="h-seq">Number in series</label>
              <input id="h-seq" class="input" inputmode="decimal" bind:value={hints.sequence} maxlength="20" /></div>
          </div>
          <div class="field"><label for="h-narr">Narrator</label>
            <input id="h-narr" class="input" bind:value={hints.narrator} maxlength="200" /></div>
          <div class="field"><label for="h-year">Year</label>
            <input id="h-year" class="input" inputmode="numeric" bind:value={hints.year} maxlength="4" /></div>
        {:else}
          <p class="sub">Only needed for files without tags.</p>
          <div class="field"><label for="h-artist">Artist</label>
            <input id="h-artist" class="input" bind:value={hints.artist} maxlength="200" /></div>
          <div class="field"><label for="h-album">Album</label>
            <input id="h-album" class="input" bind:value={hints.album} maxlength="200" /></div>
        {/if}

        <h2 class="h2 flush">Files ({chosen.length})</h2>
        <ul class="files" aria-label="Chosen files">
          {#each chosen as f, i (f.name + i)}
            {@const err = validation.perFile[i]}
            <li class="chosen" class:bad={err !== null}>
              <span class="grow">
                <span class="fname" tabindex="-1" id={i === firstErrorIdx ? "first-upload-error" : undefined}>{f.name}</span>
                <span class="sub" class:warnText={err !== null}>{err ?? compactBytes(f.size)}</span>
              </span>
              <button type="button" class="x" aria-label={`Remove ${f.name}`} onclick={() => dropChosen(i)}>
                <Icon name="close" size={20} />
              </button>
            </li>
          {/each}
        </ul>
        {#if validation.general}<p class="alert" role="alert">{validation.general}</p>{/if}
        {#if startError}<p class="alert" role="alert">{startError}</p>{/if}
        <div class="btns">
          <button type="button" class="btn-secondary big" onclick={() => (chosen = [])}>Cancel</button>
          <button type="submit" class="btn-primary big" disabled={!validation.ok || starting || controlsOff}>Start upload</button>
        </div>
      </form>
    {/if}
  {/if}

  <div class="qhead">
    <h2 class="h2 flush">Queue</h2>
    {#if uploads.hasFinished}
      <button class="clear" onclick={() => uploads.clearFinished()}>Clear finished</button>
    {/if}
  </div>
  <div class="sr-only" aria-live="polite">{uploads.announcement}</div>

  {#each shownBatches as b (b.id)}
    <div class="ghead">
      <span class="gname">{b.label} · {visibleFiles(b).length} {visibleFiles(b).length === 1 ? "file" : "files"}</span>
      <span class="gstat" class:warnText={b.error !== null || b.phase === "failed" || b.phase === "partial"}>{groupStatus(b)}</span>
    </div>
    {#each visibleFiles(b) as f (f.id)}
      {@const href = openHref(b, f)}
      <div class="qrow">
        <span class="qico" style="color: {colour(f)}">
          {#if f.phase === "added"}<Icon name="check" size={18} />
          {:else if f.phase === "failed"}<Icon name="alert" size={18} />
          {:else}<Icon name="upload" size={18} />{/if}
        </span>
        <span class="grow">
          <span class="fname">{f.name}</span>
          <span
            class="pbar"
            role="progressbar"
            aria-label={f.name}
            aria-valuemin="0"
            aria-valuemax="100"
            aria-valuenow={pct(f)}
          ><span style="display: block; height: 100%; width: {pct(f)}%; background: {colour(f)}"></span></span>
          <span class="sub" class:warnText={f.phase === "failed"}>{fileMeta(f)}</span>
        </span>
        {#if f.phase === "uploading" || f.phase === "waiting"}
          <button class="x" aria-label={`Cancel ${f.name}`} onclick={() => uploads.removeFile(b.id, f.id)}>
            <Icon name="close" size={20} />
          </button>
        {:else if f.phase === "failed" && f.retryable}
          <button class="pill" aria-label={`Retry ${f.name}`} onclick={() => uploads.retryFile(b.id, f.id)}>Retry</button>
        {:else if f.phase === "failed" || f.phase === "skipped"}
          <button class="pill" aria-label={`Remove ${f.name}`} onclick={() => uploads.removeFile(b.id, f.id)}>Remove</button>
        {:else if href}
          <a class="pill" {href} aria-label={`Open ${f.name}`}>Open</a>
        {:else}
          <span class="spacer"></span>
        {/if}
      </div>
    {/each}
  {/each}
  {#if shownBatches.length === 0}
    <p class="empty">The queue is empty.</p>
  {/if}

  {#if groups.length > 0 || groupsError}
    <h2 class="h2">Your uploads</h2>
    {#if groupsError}<p class="alert msg" role="alert">{groupsError}</p>{/if}
    <ul class="files yours" aria-label="Your uploads">
      {#each groups as g (g.id)}
        <li class="chosen">
          <span class="grow">
            <span class="fname">{folderLabel(g)}</span>
            <span class="sub">
              {g.files} {g.files === 1 ? "file" : "files"} · {compactBytes(g.bytes)} · {timeAgo(g.uploadedAt)}{g.uploader ? ` · by ${g.uploader.name}` : ""}
            </span>
          </span>
          {#if g.canDelete}
            <button
              class="pill danger"
              aria-label={`Remove ${folderLabel(g)}`}
              disabled={offline}
              onclick={() => { confirm = g; removeError = null; }}>Remove</button>
          {/if}
        </li>
      {/each}
    </ul>
  {/if}

  <div class="note">
    <Icon name="alert" size={18} />
    <p>
      Files are checked, filed in the library folder and scanned automatically. New items appear once the scan finishes.
      Keep this page open while files upload; a failed file resumes from its last finished chunk. Uploads stop if you close the tab.
    </p>
  </div>
{/if}
</div>

<NewLibrarySheet
  open={newOpen}
  onclose={() => (newOpen = false)}
  oncreated={(l) => {
    newOpen = false;
    libId = l.id;
  }}
/>

<Sheet open={confirm !== null} title="Remove from the library?" onclose={() => (confirm = null)}>
  {#if confirm}
    <p class="sub conf">
      This deletes the files from storage and frees {compactBytes(confirm.bytes)}. Listening progress stays, and playlist entries show as unavailable.
    </p>
    {#if removeError}<p class="alert" role="alert">{removeError}</p>{/if}
    <div class="btns">
      <button class="btn-secondary big" onclick={() => (confirm = null)}>Cancel</button>
      <button class="btn-danger big" disabled={removing} onclick={remove}>Remove</button>
    </div>
  {/if}
</Sheet>

<style>
  @media (min-width: 700px) {
    .page { max-width: var(--col); margin: 0 auto; }
  }
  .top { display: flex; align-items: center; gap: 4px; padding: 8px 8px 0; }
  .top h1 { font-family: var(--font-display); font-size: 22px; font-weight: 700; letter-spacing: -0.01em; }
  .back { width: 44px; height: 44px; display: flex; align-items: center; justify-content: center; }
  .banner { margin: 12px 16px 0; padding: 10px 12px; border-radius: 8px; background: var(--accent-bg); color: var(--accent-text); font-size: 13px; display: flex; gap: 8px; align-items: center; }
  .panel { margin: 24px 16px 0; padding: 24px 16px; border-radius: 10px; background: var(--surface-2); display: flex; flex-direction: column; align-items: center; gap: 10px; text-align: center; }
  .panel h2 { font-family: var(--font-display); font-size: 18px; font-weight: 700; }
  .panel p { font-size: 14px; color: var(--text-2); line-height: 1.5; }
  .pico { color: var(--accent-text); }
  .back-link { display: flex; align-items: center; justify-content: center; height: 48px; padding: 0 24px; margin-top: 8px; }
  .blk { display: flex; flex-direction: column; gap: 8px; padding: 12px 16px 0; }
  .blk label { font-size: 13px; font-weight: 600; color: var(--text-2); }
  select { height: 48px; border-radius: 6px; border: 1px solid var(--border); background: var(--chip); color: var(--text); padding: 0 12px; font-size: 15px; }
  .sub { font-size: 12px; color: var(--muted); line-height: 1.5; }
  .warn, .warnText { color: var(--danger-text); font-size: 12px; }
  .h2 { margin: 24px 16px 4px; font-family: var(--font-display); font-size: 20px; font-weight: 700; }
  .h2.flush { margin: 0; }
  .details .h2.flush { margin-top: 12px; }
  .drop { margin: 16px 16px 0; border: 2px dashed var(--border-strong); border-radius: 10px; padding: 24px 16px; display: flex; flex-direction: column; align-items: center; gap: 10px; text-align: center; }
  .drop.dim { opacity: 0.55; }
  .dico { color: var(--accent-text); }
  .dt { font-size: 14px; color: var(--text-2); }
  .choose, .pill.accent { position: relative; height: 44px; padding: 0 20px; border-radius: 22px; background: var(--accent); color: var(--on-accent); font-size: 14px; font-weight: 700; display: flex; align-items: center; cursor: pointer; }
  .choose.disabled, .pill.accent.disabled { background: var(--chip); color: var(--dim); cursor: not-allowed; }
  .choose input, .pill input { position: absolute; inset: 0; width: 100%; height: 100%; opacity: 0; cursor: pointer; }
  .card { margin: 8px 16px 0; padding: 12px; border-radius: 8px; background: var(--surface-2); display: flex; flex-direction: column; gap: 10px; }
  .btnrow { display: flex; gap: 8px; flex-wrap: wrap; }
  .grow { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 4px; }
  .nm { font-size: 14px; font-weight: 600; }
  .pill { height: 44px; min-width: 44px; padding: 0 14px; border-radius: 22px; background: var(--chip); font-size: 13px; font-weight: 700; display: inline-flex; align-items: center; justify-content: center; color: var(--text); }
  .pill.danger { color: var(--danger-link); }
  .details { margin: 16px 16px 0; display: flex; flex-direction: column; gap: 8px; }
  .two { display: grid; grid-template-columns: 2fr 1fr; gap: 8px; }
  .files { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; }
  .chosen { display: flex; align-items: center; gap: 8px; padding: 8px 0 8px 0; border-bottom: 1px solid var(--surface-2); }
  .fname { font-size: 14px; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; outline-offset: 2px; }
  .x { width: 44px; height: 44px; display: flex; align-items: center; justify-content: center; color: var(--text-2); flex: none; }
  .btns { display: flex; gap: 8px; margin-top: 8px; }
  .btns > :global(button) { flex: 1; }
  .big { height: 48px; }
  .qhead { display: flex; align-items: center; justify-content: space-between; margin: 28px 16px 4px; }
  .clear { height: 44px; padding: 0 4px; font-size: 13px; font-weight: 600; color: var(--text-2); }
  .ghead { display: flex; flex-direction: column; gap: 2px; margin: 12px 16px 0; }
  .gname { font-size: 13px; font-weight: 700; color: var(--text-2); }
  .gstat { font-size: 12px; color: var(--muted); }
  .qrow { display: flex; align-items: center; gap: 12px; padding: 10px 8px 10px 16px; }
  .qico { width: 40px; height: 40px; flex: none; border-radius: 8px; background: var(--surface-2); display: flex; align-items: center; justify-content: center; }
  .pbar { display: block; height: 4px; border-radius: 2px; background: var(--border); overflow: hidden; }
  .spacer { width: 44px; flex: none; }
  .empty { margin: 12px 16px 0; font-size: 14px; color: var(--muted); text-align: center; }
  .msg { margin: 0 16px 8px; }
  .yours { margin: 0 16px; }
  .note { margin: 20px 16px 24px; padding: 12px 14px; border-radius: 8px; background: var(--surface-2); display: flex; gap: 10px; align-items: flex-start; color: var(--muted); }
  .note p { font-size: 12px; line-height: 1.55; color: var(--text-2); }
  .conf { margin-top: 8px; font-size: 13px; }
</style>
