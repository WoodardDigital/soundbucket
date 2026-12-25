<script lang="ts">
import type { ShareOut } from "@soundbucket/api";
import { untrack } from "svelte";
import { api } from "../api/client";
import { session } from "../auth/session.svelte";
import { formatClock, songCount } from "../format";
import PlaylistTile from "../music/PlaylistTile.svelte";
import { player } from "../player/engine.svelte";
import { musicPlayer } from "../player/music-engine.svelte";
import Cover from "../ui/Cover.svelte";
import Icon from "../ui/Icon.svelte";
import Sheet from "../ui/Sheet.svelte";
import { toast } from "../ui/toast.svelte";
import { type PreviewSource, readDuration, resolveSource, SharePreview } from "./preview.svelte";
import RangeSlider from "./RangeSlider.svelte";
import {
  capSentence,
  clampToFile,
  defaultRange,
  FALLBACK_LIMITS,
  isShareable,
  type Range,
  rangeProblem,
  seconds,
  songCapNote,
  startAtPosition,
} from "./range";
import { sharesStore } from "./store.svelte";
import { absoluteShareUrl, expiresText, failureText, KIND_LABEL, shareErrorText } from "./text";

/**
 * The Share sheet, mounted once in the root layout. Pick a part (a two-handle slider), listen to it,
 * make the link, copy or send it. The clip itself is cut on the server.
 */
const POLL_MS = 1000;
/** After this long the link is shown anyway: it works, and the public page waits for the clip. */
const POLL_GIVE_UP_MS = 60_000;

const target = $derived(sharesStore.target);
const limits = $derived(sharesStore.limits ?? { ...FALLBACK_LIMITS });
const preview = new SharePreview();

type Load = "loading" | "ready" | "error";
let load = $state<Load>("loading");
let source = $state<PreviewSource | null>(null);
let range = $state<Range | null>(null);
let tooShort = $state(false);
let checking = $state(false);
let unknownLength = $state(false);
let busy = $state(false);
let preparing = $state(false);
let error = $state<string | null>(null);
let made = $state<ShareOut | null>(null);
let madeUrl = $state("");
let requested = $state<{ startMs: number; endMs: number } | null>(null);
let token = 0;

/** Where the main player is in this very item, or null when something else (or nothing) is loaded. */
const loadedAt = $derived.by<number | null>(() => {
  const t = target;
  if (!t) return null;
  if (t.kind === "track") return musicPlayer.current?.id === t.id ? musicPlayer.positionMs : null;
  const p = player.target;
  if (!p || p.id !== t.id) return null;
  if (t.kind === "episode") return p.targetType === "episode" ? player.positionMs : null;
  return p.targetType === "book" ? player.positionMs : null;
});

const problem = $derived(range && target ? rangeProblem(range, target.kind, limits) : null);
const fileClamp = $derived(
  range && source && target && (target.kind === "book" || target.kind === "sermon")
    ? clampToFile(source.files, range.startMs, range.endMs, limits.minMs)
    : null,
);
const noFileRoom = $derived(
  !!range &&
    !!source &&
    !!target &&
    (target.kind === "book" || target.kind === "sermon") &&
    fileClamp === null,
);
const offline = $derived(session.offline);
const canPick = $derived(load === "ready" && !!range && !made);
const isPlaylist = $derived(target?.kind === "playlist");
const playlistNote = $derived(
  target?.playlist ? songCapNote(limits.maxMusicMs, target.playlist.longestMs) : null,
);

$effect(() => {
  const t = target;
  const mine = ++token;
  preview.stop();
  source = null;
  range = null;
  tooShort = false;
  checking = false;
  unknownLength = false;
  busy = false;
  preparing = false;
  error = null;
  made = null;
  requested = null;
  if (!t) return;
  if (t.kind === "playlist") {
    // a whole playlist: nothing to pick, nothing to load but the limits
    load = "loading";
    void untrack(async () => {
      if (!sharesStore.limits) await sharesStore.load();
      if (mine === token) load = "ready";
    });
    return () => {
      token++;
    };
  }
  load = "loading";
  void untrack(async () => {
    try {
      if (!sharesStore.limits) await sharesStore.load();
      const src = await resolveSource(t);
      if (mine !== token) return;
      let duration = t.durationMs && t.durationMs > 0 ? t.durationMs : (src.durationMs ?? 0);
      if (duration <= 0 && src.files[0]) {
        checking = true;
        duration = (await readDuration(src.files[0].url)) ?? 0;
        if (mine !== token) return;
        checking = false;
        if (duration <= 0) unknownLength = true;
      }
      const lim = sharesStore.limits ?? FALLBACK_LIMITS;
      source = src;
      if (unknownLength) {
        // nothing to build a picker from
      } else if (!isShareable(duration, lim)) {
        tooShort = true;
      } else {
        range = defaultRange({
          kind: t.kind,
          durationMs: duration,
          limits: lim,
          positionMs: loadedAt,
        });
      }
      load = "ready";
    } catch {
      if (mine === token) load = "error";
    }
  });
  return () => {
    // closing, or switching to another item, ends any preview and any waiting for a clip
    token++;
    preview.stop();
  };
});

function close() {
  preview.stop();
  sharesStore.close();
}

function togglePreview() {
  if (preview.active) return preview.stop();
  if (!range || !source) return;
  preview.play(source, range.startMs, range.endMs);
}

function startHere() {
  if (range && loadedAt !== null) range = startAtPosition(range, loadedAt);
}

function onrange(next: Range) {
  // a new selection ends a running preview: it would be playing something else
  if (preview.active) preview.stop();
  range = next;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function create() {
  const t = target;
  const r = range;
  if (!t || busy) return;
  if (t.kind !== "playlist" && (!r || problem)) return;
  const mine = token;
  preview.stop();
  busy = true;
  error = null;
  requested = r ? { startMs: r.startMs, endMs: r.endMs } : null;
  try {
    let s = await api.createShare(
      t.kind === "playlist"
        ? { kind: "playlist", id: t.id }
        : { kind: t.kind, id: t.id, startMs: r?.startMs ?? 0, endMs: r?.endMs ?? 0 },
    );
    if (mine !== token) return;
    const began = Date.now();
    preparing = s.state === "preparing";
    while (s.state === "preparing" && Date.now() - began < POLL_GIVE_UP_MS) {
      await sleep(POLL_MS);
      if (mine !== token) return;
      s = await api.share(s.id);
    }
    if (mine !== token) return;
    if (s.state === "failed") {
      error = failureText(s.failure);
      return;
    }
    made = s;
    madeUrl = absoluteShareUrl(s.url);
  } catch (err) {
    if (mine === token) error = shareErrorText(err, { kind: t.kind, limits: sharesStore.limits });
  } finally {
    if (mine === token) {
      busy = false;
      preparing = false;
    }
  }
}

let linkInput = $state<HTMLInputElement | null>(null);
async function copy() {
  try {
    await navigator.clipboard.writeText(madeUrl);
    toast.show("Link copied");
  } catch {
    // no clipboard permission: select the text so Ctrl+C or a long press works
    linkInput?.select();
    toast.show("Press Copy on your keyboard to copy the link");
  }
}

const canNativeShare = () =>
  typeof navigator !== "undefined" && typeof navigator.share === "function";
async function nativeShare() {
  if (!made) return;
  try {
    await navigator.share({ title: made.title, url: madeUrl });
  } catch (err) {
    if (!(err instanceof DOMException && err.name === "AbortError"))
      toast.show("Couldn't open sharing");
  }
}

/** The server cuts an audiobook or sermon clip at the end of its file; say so when that happens. */
const usedNote = $derived.by(() => {
  if (!made || !requested || made.kind === "playlist") return null;
  if (made.startMs === requested.startMs && made.endMs === requested.endMs) return null;
  return `This part of the recording ends at ${formatClock(made.endMs)}, so your clip is ${seconds(made.endMs - made.startMs)} instead of ${seconds(requested.endMs - requested.startMs)}.`;
});
</script>

<Sheet open={!!target} title={isPlaylist ? "Share playlist" : "Share a clip"} onclose={close}>
  {#if target}
    <div class="who">
      <span class="art">
        {#if target.kind === "playlist"}
          <PlaylistTile name={target.title} liked={target.playlist?.liked ?? false} coverAlbumId={target.coverId || null} coverHash={target.coverHash} />
        {:else}
          <Cover id={target.coverId} title={target.title} coverHash={target.coverHash} />
        {/if}
      </span>
      <span class="txt">
        <span class="kind">{KIND_LABEL[target.kind]}</span>
        <span class="t">{target.title}</span>
        {#if target.subtitle}<span class="s">{target.subtitle}</span>{/if}
      </span>
    </div>

    {#if made}
      <div class="done" data-testid="share-done">
        <p class="ok"><Icon name="check-circle" size={18} /> Your link is ready</p>
        <label class="lbl" for="share-link">Link</label>
        <input id="share-link" class="link" readonly value={madeUrl} bind:this={linkInput} onfocus={(e) => e.currentTarget.select()} />
        <div class="row">
          <button type="button" class="btn-primary" onclick={() => void copy()}>
            <Icon name="copy" size={18} /> Copy
          </button>
          {#if canNativeShare()}
            <button type="button" class="btn-secondary" onclick={() => void nativeShare()}>
              <Icon name="share" size={18} /> Share…
            </button>
          {/if}
        </div>
        <p class="meta" data-testid="share-used">
          {#if made.kind === "playlist"}
            {songCount(made.trackCount ?? target.playlist?.trackCount ?? 0)}
          {:else}
            {formatClock(made.startMs)} to {formatClock(made.endMs)} · {seconds(made.endMs - made.startMs)}
          {/if}
        </p>
        {#if usedNote}<p class="note" role="status">{usedNote}</p>{/if}
        <p class="note">
          Anyone with the link can listen to this {made.kind === "playlist" ? "playlist" : "clip"}, without an account. {expiresText(made.expiresAt)}.
          You can remove the link any time under Library, My shares.
        </p>
        <button type="button" class="btn-secondary wide" onclick={close}>Done</button>
      </div>
    {:else if load === "loading"}
      <p class="state" aria-busy="true">{checking ? "Checking the length…" : "Loading…"}</p>
    {:else if load === "error"}
      <p class="alert" role="alert">Couldn't load this for sharing. Check your connection and try again.</p>
      <button type="button" class="btn-secondary wide" onclick={() => sharesStore.open({ ...target })}>Try again</button>
    {:else if target.kind === "playlist"}
      <p class="note first" data-testid="playlist-note">
        Anyone with the link can listen to the {songCount(target.playlist?.trackCount ?? 0)} in this playlist. It is a copy of
        the playlist as it is now; later changes are not included. It stops working after {sharesStore.limits?.ttlDays ?? 30} days, or when
        you revoke it in My shares.
        {#if playlistNote}<span data-testid="cap-note">{playlistNote}</span>{/if}
      </p>
      {#if error}<p class="alert" role="alert">{error}</p>{/if}
      {#if offline}<p class="note">Sharing needs a connection.</p>{/if}
      <button type="button" class="btn-primary wide" disabled={busy || offline} onclick={() => void create()}>
        {busy ? "Creating…" : "Create link"}
      </button>
      {#if busy}<p class="note" role="status">Making the link…</p>{/if}
    {:else if unknownLength}
      <p class="state">The length of this episode isn't known yet, so it can't be clipped.</p>
    {:else if tooShort}
      <p class="state">This is too short to share. Clips must be at least {seconds(limits.minMs)}.</p>
    {:else if range}
      <RangeSlider {range} {onrange} markerMs={preview.status === "playing" ? preview.positionMs : null} />
      <p class="note" data-testid="cap-note">{capSentence(target.kind, limits[target.kind === "track" ? "maxMusicMs" : "maxSpokenMs"])}</p>
      {#if fileClamp?.clamped}
        <p class="note" role="status" data-testid="file-note">
          This part of the recording ends at {formatClock(fileClamp.endMs)}. The clip will stop there.
        </p>
      {:else if noFileRoom}
        <p class="note" role="status">There is less than {seconds(limits.minMs)} left in this part of the recording. Move the start earlier.</p>
      {/if}

      <div class="tools">
        {#if loadedAt !== null}
          <button type="button" class="btn-secondary" onclick={startHere}>Start at current position</button>
        {/if}
        <button
          type="button"
          class="btn-secondary"
          disabled={!canPick || offline || noFileRoom || !!problem}
          aria-pressed={preview.active}
          onclick={togglePreview}
        >
          <Icon name={preview.active ? "pause-fill" : "play"} size={18} />
          {preview.status === "loading" ? "Loading preview…" : preview.status === "playing" ? "Stop preview" : "Preview"}
        </button>
      </div>
      {#if preview.error}<p class="alert" role="alert">{preview.error}</p>{/if}
      {#if error}<p class="alert" role="alert">{error}</p>{/if}
      {#if offline}<p class="note">Sharing needs a connection.</p>{/if}

      <button
        type="button"
        class="btn-primary wide"
        disabled={busy || offline || !!problem || noFileRoom}
        onclick={() => void create()}
      >
        {busy ? "Creating…" : "Create link"}
      </button>
      {#if busy}<p class="note" role="status">{preparing ? "Preparing your clip…" : "Making the link…"}</p>{/if}
      <p class="note">Anyone with the link can listen to this clip. The link works for {sharesStore.limits?.ttlDays ?? 30} days.</p>
    {/if}
  {/if}
</Sheet>

<style>
  .who { display: flex; align-items: center; gap: 12px; padding: 4px 0 12px; }
  .art { width: 56px; flex: none; border-radius: 6px; overflow: hidden; display: block; }
  .txt { min-width: 0; display: flex; flex-direction: column; gap: 1px; }
  .kind { font-size: 11px; font-weight: 700; letter-spacing: 0.04em; text-transform: uppercase; color: var(--accent-text); }
  .t { font-size: 15px; font-weight: 600; overflow-wrap: anywhere; }
  .s { font-size: 13px; color: var(--muted); overflow-wrap: anywhere; }
  .state { margin: 24px 0; text-align: center; color: var(--muted); font-size: 14px; }
  .note.first { margin-top: 0; }
  .note { margin: 10px 0 0; font-size: 12px; line-height: 1.5; color: var(--muted); }
  .meta { margin: 10px 0 0; font-size: 13px; color: var(--text-2); font-variant-numeric: tabular-nums; }
  .tools { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 14px; }
  .tools > :global(button) { flex: 1 1 auto; min-height: 48px; display: inline-flex; align-items: center; justify-content: center; gap: 8px; }
  .wide { width: 100%; min-height: 48px; margin-top: 14px; display: inline-flex; align-items: center; justify-content: center; gap: 8px; }
  .alert { margin: 12px 0 0; }
  .done { display: flex; flex-direction: column; }
  .ok { margin: 0 0 12px; display: flex; align-items: center; gap: 8px; font-weight: 700; color: var(--ok); }
  .lbl { font-size: 13px; font-weight: 600; color: var(--text-2); margin-bottom: 6px; }
  .link { width: 100%; height: 48px; font-size: 14px; }
  .row { display: flex; gap: 8px; margin-top: 10px; }
  .row > :global(button) { flex: 1; min-height: 48px; display: inline-flex; align-items: center; justify-content: center; gap: 8px; }
</style>
