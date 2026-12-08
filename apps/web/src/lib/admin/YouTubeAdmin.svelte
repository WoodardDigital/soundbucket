<script lang="ts">
import { onMount } from "svelte";
import { ApiError } from "$lib/api/client";
import { toast } from "$lib/ui/toast.svelte";
import {
  BACKENDS,
  backendStateText,
  failureText,
  YOUTUBE_TOS_TEXT,
  type YoutubeAdminStatus,
  type YoutubeBackend,
  youtubeApi,
  youtubeErrorMessage,
  ytdlpOutcomeText,
} from "$lib/youtube/api";

/**
 * Admin > YouTube (spec 9.1 and 9.8): the on/off switch with its terms acknowledgement, the backend,
 * and what is going wrong (a blocked backend, failing sources).
 */
let status = $state<YoutubeAdminStatus | null>(null);
let error = $state<string | null>(null);
let off = $state(false);
let busy = $state(false);
let formError = $state<string | null>(null);

let enabled = $state(false);
let backend = $state<YoutubeBackend>("ytdlp_local");
let invidiousUrl = $state("");
let ack = $state(false);
let cookieText = $state("");
let cookieBusy = $state(false);
let cookieError = $state<string | null>(null);
let ytBusy = $state(false);

function adopt(s: YoutubeAdminStatus) {
  status = s;
  enabled = s.enabled;
  backend = s.backend;
  invidiousUrl = s.invidiousUrl ?? "";
}

async function load() {
  error = null;
  try {
    adopt(await youtubeApi.adminStatus());
  } catch (e) {
    if (e instanceof ApiError && e.status === 404) off = true;
    else error = "Couldn't read YouTube's status.";
  }
}
onMount(() => void load());

const dirty = $derived(
  !!status &&
    (enabled !== status.enabled ||
      backend !== status.backend ||
      (backend === "invidious" && invidiousUrl.trim() !== (status.invidiousUrl ?? ""))),
);
/** Turning it on needs the box ticked, and an address when the backend is Invidious. */
const turningOn = $derived(enabled && !status?.enabled);
const canSave = $derived(
  dirty &&
    !busy &&
    (!turningOn || ack) &&
    (backend !== "invidious" || !enabled || invidiousUrl.trim().length > 0),
);

async function save() {
  if (!canSave) return;
  busy = true;
  formError = null;
  try {
    const next = await youtubeApi.adminSettings({
      enabled,
      backend,
      ...(backend === "invidious" ? { invidiousUrl: invidiousUrl.trim() } : {}),
      ...(turningOn ? { tosAck: true } : {}),
    });
    ack = false;
    toast.show("Saved.");
    if (next && typeof next === "object" && "backendState" in next) adopt(next);
    else await load();
  } catch (e) {
    formError =
      e instanceof ApiError && e.isNetwork
        ? "Can't reach the server."
        : e instanceof ApiError && e.code === "tos_ack_required"
          ? "Tick the box to accept the terms first."
          : e instanceof ApiError && e.code === "invalid_invidious_url"
            ? "That isn't a valid Invidious address."
            : e instanceof ApiError && e.code === "youtube_backend_unavailable"
              ? youtubeErrorMessage(e)
              : "Couldn't save. Try again.";
  } finally {
    busy = false;
  }
}

async function unblock() {
  if (busy) return;
  busy = true;
  try {
    await youtubeApi.adminUnblock();
    toast.show("Retrying now.");
    await load();
  } catch {
    toast.show("Couldn't retry. Try again.");
  } finally {
    busy = false;
  }
}

async function ytdlp(kind: "update" | "rollback") {
  if (ytBusy) return;
  ytBusy = true;
  try {
    const r =
      kind === "update"
        ? await youtubeApi.adminUpdateYtdlp()
        : await youtubeApi.adminRollbackYtdlp();
    toast.show(ytdlpOutcomeText(r?.outcome, kind));
    await load();
  } catch (e) {
    toast.show(
      e instanceof ApiError && e.code === "nothing_to_roll_back"
        ? "There is no previous yt-dlp version."
        : kind === "update"
          ? "Couldn't update yt-dlp. Try again."
          : "Couldn't roll back. Try again.",
    );
  } finally {
    ytBusy = false;
  }
}

async function saveCookies() {
  const text = cookieText.trim();
  if (!text || cookieBusy) return;
  cookieBusy = true;
  cookieError = null;
  try {
    await youtubeApi.adminSetCookies(text);
    cookieText = "";
    toast.show("Cookies saved.");
    await load();
  } catch (e) {
    cookieError =
      e instanceof ApiError && e.isNetwork
        ? "Can't reach the server."
        : "Couldn't save the cookies. Check the file and try again.";
  } finally {
    cookieBusy = false;
  }
}

async function removeCookies() {
  if (cookieBusy) return;
  cookieBusy = true;
  cookieError = null;
  try {
    await youtubeApi.adminClearCookies();
    toast.show("Cookies removed.");
    await load();
  } catch {
    cookieError = "Couldn't remove the cookies. Try again.";
  } finally {
    cookieBusy = false;
  }
}

const available = (id: YoutubeBackend) => !status || status.availableBackends.includes(id);
const dateOf = (ms: number | null | undefined) => (ms ? new Date(ms).toLocaleDateString() : null);

const blocked = $derived(status?.backendState.status === "blocked");
const brokenSources = $derived((status?.sources ?? []).filter((s) => s.listError));
const needsAttention = $derived(
  !!status?.enabled && (blocked || brokenSources.length > 0 || (status?.queue.failed ?? 0) > 0),
);
</script>

<section class="card" aria-labelledby="yt-h">
  <div class="head">
    <h2 id="yt-h" class="h2">YouTube</h2>
    <button class="pill" disabled={busy} onclick={() => void load()}>Refresh</button>
  </div>

  {#if off}
    <p class="note">This server doesn't support YouTube sources.</p>
  {:else if error}
    <p class="err" role="alert">{error}</p>
  {:else if !status}
    <p class="note" aria-busy="true">Loading…</p>
  {:else}
    {#if status.forceDisabled}
      <p class="note" role="status">YouTube is turned off by the server's configuration. The setting below has no effect.</p>
    {/if}

    {#if status.problem}
      <p class="problem" role="alert">{status.problem}</p>
    {/if}

    {#if needsAttention}
      <p class="alert" role="alert">YouTube needs attention. Details below.</p>
    {/if}

    <label class="check">
      <input type="checkbox" bind:checked={enabled} />
      <span class="t"><span class="l">Allow YouTube channels and playlists</span><span class="h">Off by default. Members who may add podcasts can then add YouTube sources.</span></span>
    </label>

    {#if turningOn}
      <label class="check ack">
        <input type="checkbox" bind:checked={ack} />
        <span class="t"><span class="l">{YOUTUBE_TOS_TEXT}</span></span>
      </label>
    {:else if status.enabled && status.tosAck}
      <p class="note">Terms accepted {new Date(status.tosAck.at).toLocaleDateString()}.</p>
    {/if}

    <div class="grp" role="radiogroup" aria-label="Backend">
      <p class="lbl">Backend</p>
      {#each BACKENDS as b (b.id)}
        <button
          type="button"
          role="radio"
          class="opt"
          class:on={backend === b.id}
          aria-checked={backend === b.id}
          disabled={!available(b.id)}
          onclick={() => (backend = b.id)}
        >
          <span class="dot" class:on={backend === b.id}></span>
          <span class="t"><span class="l">{b.label}</span><span class="h">{available(b.id) ? b.help : "Not available on this server yet."}</span></span>
        </button>
      {/each}
    </div>

    {#if backend === "invidious"}
      <label class="lbl" for="yt-inv">Invidious address</label>
      <input id="yt-inv" class="input" inputmode="url" autocomplete="off" placeholder="https://invidious.example.com" bind:value={invidiousUrl} />
    {/if}

    {#if formError}<p class="err" role="alert">{formError}</p>{/if}
    <button class="save" disabled={!canSave} onclick={() => void save()}>{busy ? "Saving…" : "Save"}</button>

    {#if status.enabled}
      <h3 class="h3">Status</h3>
      <ul class="checks">
        <li class="check2" class:bad={blocked}>
          <span class="mark" aria-hidden="true">{blocked ? "!" : "✓"}</span>
          <span class="body">
            <span class="lab">Backend</span>
            <span class="det">{backendStateText(status.backendState)}</span>
            {#if blocked}
              <button class="link" disabled={busy} onclick={() => void unblock()}>Retry now</button>
            {/if}
          </span>
        </li>
        <li class="check2" class:bad={status.queue.failed > 0}>
          <span class="mark" aria-hidden="true">{status.queue.failed > 0 ? "!" : "✓"}</span>
          <span class="body">
            <span class="lab">Downloads</span>
            <span class="det">{status.queue.queued} waiting · {status.queue.leased} running · {status.queue.failed} failed</span>
          </span>
        </li>
      </ul>

      {#if status.recentErrors.length > 0}
        <h3 class="h3">Recent problems</h3>
        <ul class="errs">
          {#each status.recentErrors as e (e.code)}
            <li><span class="det">{failureText(e.code)}</span> <span class="cnt">{e.count}×</span></li>
          {/each}
        </ul>
      {/if}

      <h3 class="h3">yt-dlp</h3>
      <p class="det">
        Version {status.ytdlp.version ?? "unknown"}{status.ytdlp.origin === "missing" ? " (not installed)" : ""}
        {#if status.ytdlp.lastUpdateAt}
          · last update {dateOf(status.ytdlp.lastUpdateAt)}{status.ytdlp.lastUpdateOk === false ? " (failed)" : ""}
        {/if}
        {#if status.ytdlp.autoUpdate} · updates itself{/if}
      </p>
      <div class="btns">
        <button class="pill" disabled={ytBusy} onclick={() => void ytdlp("update")}>Update now</button>
        {#if status.ytdlp.canRollback}
          <button class="pill" disabled={ytBusy} onclick={() => void ytdlp("rollback")}>Roll back</button>
        {/if}
      </div>

      <h3 class="h3">Cookies</h3>
      <p class="det">
        {#if status.cookies.source === "none"}No cookies set.
        {:else if status.cookies.source === "env"}Using a cookies file mounted on the server{dateOf(status.cookies.setAt) ? `, set ${dateOf(status.cookies.setAt)}` : ""}.
        {:else}Cookies stored on the server{dateOf(status.cookies.setAt) ? `, set ${dateOf(status.cookies.setAt)}` : ""}.{/if}
      </p>
      {#if status.cookies.source !== "env"}
        <label class="lbl" for="yt-cookies">Paste cookies.txt</label>
        <textarea id="yt-cookies" class="input area" rows="4" autocomplete="off" spellcheck="false" placeholder="# Netscape HTTP Cookie File" bind:value={cookieText}></textarea>
        {#if cookieError}<p class="err" role="alert">{cookieError}</p>{/if}
        <div class="btns">
          <button class="pill" disabled={cookieBusy || !cookieText.trim()} onclick={() => void saveCookies()}>Save cookies</button>
          {#if status.cookies.source === "stored"}
            <button class="pill" disabled={cookieBusy} onclick={() => void removeCookies()}>Remove cookies</button>
          {/if}
        </div>
      {/if}

      <h3 class="h3">Sources</h3>
      {#if status.sources.length === 0}
        <p class="note">No YouTube sources yet.</p>
      {:else}
        <ul class="srcs">
          {#each status.sources as s (s.itemId)}
            <li class="src" class:bad={!!s.listError}>
              <a href="/podcasts/{s.itemId}" class="sname">{s.title ?? (s.kind === "playlist" ? "Playlist" : "Channel")}</a>
              <span class="det">
                {s.kind === "playlist" ? "Playlist" : "Channel"} · {s.videos} videos
              </span>
              {#if s.listError}
                <span class="fix" role="alert">Blocked: {failureText(s.listError)}</span>
              {/if}
            </li>
          {/each}
        </ul>
      {/if}
    {/if}
  {/if}
</section>

<style>
  .card {
    margin: 8px 16px;
    padding: 12px 14px;
    background: var(--surface-2);
    border-radius: 8px;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  .head {
    display: flex;
    align-items: center;
    justify-content: space-between;
  }
  .h2 {
    font-family: var(--font-display);
    font-size: 18px;
    font-weight: 700;
    margin: 0;
  }
  .h3 {
    margin: 10px 0 0;
    font-size: 14px;
    font-weight: 700;
  }
  .pill {
    min-height: 44px;
    padding: 0 14px;
    border-radius: 22px;
    background: var(--chip);
    font-size: 13px;
    font-weight: 700;
  }
  .note,
  .err {
    margin: 0;
    font-size: 13px;
    color: var(--muted);
  }
  .err,
  .alert {
    color: var(--danger-text);
  }
  .problem {
    margin: 0;
    padding: 10px 12px;
    border-radius: 8px;
    background: var(--bad-bg);
    color: var(--danger-text);
    font-size: 14px;
    font-weight: 700;
  }
  .btns {
    display: flex;
    gap: 8px;
    flex-wrap: wrap;
  }
  .area {
    height: auto;
    padding: 8px 10px;
    font-family: monospace;
    font-size: 12px;
  }
  .opt:disabled {
    opacity: 0.5;
  }
  .alert {
    margin: 0;
    font-size: 13px;
    font-weight: 700;
  }
  .check {
    display: flex;
    align-items: flex-start;
    gap: 12px;
    min-height: 44px;
    cursor: pointer;
  }
  .check input {
    width: 20px;
    height: 20px;
    margin-top: 2px;
    accent-color: var(--accent);
    flex: none;
  }
  .t {
    display: flex;
    flex-direction: column;
    gap: 2px;
    text-align: left;
  }
  .l {
    font-size: 14px;
    font-weight: 600;
  }
  .h {
    font-size: 12px;
    color: var(--muted);
  }
  .lbl {
    margin: 4px 0 6px;
    font-size: 12px;
    font-weight: 600;
    color: var(--text-2);
  }
  .grp {
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .opt {
    display: flex;
    align-items: flex-start;
    gap: 10px;
    min-height: 56px;
    padding: 8px;
    border-radius: 8px;
    border: 2px solid transparent;
    text-align: left;
  }
  .opt.on {
    border-color: var(--accent);
  }
  .dot {
    width: 16px;
    height: 16px;
    margin-top: 2px;
    border-radius: 50%;
    border: 2px solid var(--border-strong);
    flex: none;
  }
  .dot.on {
    border-color: var(--accent);
    background: var(--accent);
  }
  .input {
    height: 44px;
    background: var(--bg);
    border-color: var(--border-strong);
    font-size: 14px;
  }
  .save {
    height: 48px;
    border-radius: 24px;
    background: var(--accent);
    color: var(--on-accent);
    font-size: 14px;
    font-weight: 700;
  }
  .save:disabled {
    opacity: 0.5;
  }
  .checks,
  .errs,
  .srcs {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  .check2 {
    display: flex;
    gap: 10px;
  }
  .mark {
    width: 22px;
    height: 22px;
    flex: none;
    border-radius: 50%;
    display: flex;
    align-items: center;
    justify-content: center;
    font-size: 12px;
    font-weight: 700;
    background: var(--ok-bg);
    color: var(--ok);
  }
  .check2.bad .mark {
    background: var(--bad-bg);
    color: var(--danger-link);
  }
  .body,
  .src {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
  }
  .lab,
  .sname {
    font-size: 14px;
    font-weight: 600;
  }
  .det {
    font-size: 13px;
    color: var(--text-2);
  }
  .fix {
    font-size: 12px;
    line-height: 1.5;
    color: var(--danger-text);
  }
  .cnt {
    font-size: 12px;
    color: var(--muted);
  }
  .link {
    align-self: flex-start;
    min-height: 44px;
    font-size: 13px;
    font-weight: 700;
    color: var(--accent-text);
    text-decoration: underline;
  }
</style>
