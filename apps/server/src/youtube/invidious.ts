/**
 * The `invidious` backend (YOUTUBE-ADSKIP-SPEC 9.5c): an instance the admin runs or trusts. Every
 * request goes through a `safeFetch` bound to that one host (purpose `youtube` for the API,
 * `youtube_media` for the audio), https only, pinned address, size and time limits; a private-network
 * instance needs an `SB_PODCAST_ALLOW_HOSTS` entry. The audio URL comes from the instance with
 * `?local=true`, so it points back at the same instance (one host, one SSRF decision); it is used at
 * once and never stored or logged.
 */
import { createWriteStream } from "node:fs";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import type { YoutubeSettings } from "../config.js";
import { FetchError, type SafeFetch } from "../podcasts/safe-fetch.js";
import {
  type AcquireJob,
  type AcquireResult,
  type BackendStatus,
  type LiveStatus,
  type ResolvedSource,
  type VideoMeta,
  type YoutubeBackend,
  YoutubeBackendError,
} from "./backend.js";
import { isYoutubeVideoId, type ParsedYoutubeInput, type YoutubeKind } from "./input.js";

const API_MAX_BYTES = 8 * 1024 * 1024;
const MAX_PAGES = 10;

export interface InvidiousDeps {
  cfg: YoutubeSettings;
  /** The configured instance origin, or null when none is set. */
  baseUrl: () => string | null;
  /** A `safeFetch` bound to this origin's host (the caller rebuilds it when the URL changes). */
  fetchFor: (origin: string) => SafeFetch;
  mediaLimits: { totalTimeoutMs: number; minBytesPerSec: number; throughputWindowMs: number };
}

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown, max = 300): string | null =>
  typeof v === "string" && v.trim() ? v.trim().slice(0, max) : null;

const IMAGE_HOST = /(^|\.)(ytimg\.com|googleusercontent\.com|ggpht\.com|youtube\.com)$/i;

/** Cover from Invidious thumbnails, which may be absolute, protocol-relative or on the instance. */
function pickThumb(list: unknown, origin: string): string | null {
  if (!Array.isArray(list)) return null;
  let best: { url: string; area: number } | null = null;
  for (const t of list) {
    if (!isObj(t) || typeof t.url !== "string") continue;
    let u: URL;
    try {
      u = new URL(t.url.startsWith("//") ? `https:${t.url}` : t.url, origin);
    } catch {
      continue;
    }
    if (u.protocol !== "https:") continue;
    // The instance itself (a proxied image) or YouTube's image hosts; nothing else.
    if (u.origin !== origin && !IMAGE_HOST.test(u.hostname)) continue;
    const area = (Number(t.width) || 0) * (Number(t.height) || 0);
    if (!best || area > best.area) best = { url: u.toString(), area };
  }
  return best?.url ?? null;
}

/** Classify an Invidious error response or message. */
function classifyApiError(
  status: number,
  message: string,
  retryAfter?: number,
): YoutubeBackendError {
  const m = message.slice(0, 300);
  if (/not a bot|sign in to confirm/i.test(m)) return new YoutubeBackendError("bot_check", m);
  if (status === 429 || /too many requests|rate.?limit/i.test(m)) {
    return new YoutubeBackendError("rate_limited", m, retryAfter);
  }
  if (/api.*(disabled|not enabled)|disabled.*api/i.test(m)) {
    return new YoutubeBackendError("misconfigured", "the instance has its API turned off");
  }
  if (
    status === 404 ||
    /not found|unavailable|private|removed|members.only|age.restricted|does not exist/i.test(m)
  ) {
    return new YoutubeBackendError("video_unavailable", m);
  }
  if (/premiere|live event|upcoming/i.test(m)) return new YoutubeBackendError("live_not_ended", m);
  if (status === 403 || status >= 500)
    return new YoutubeBackendError("network", m || `HTTP ${status}`);
  return new YoutubeBackendError("list_failed", m || `HTTP ${status}`);
}

const liveOf = (v: Json): LiveStatus =>
  v.liveNow === true ? "live" : v.isUpcoming === true || v.premiereTimestamp ? "upcoming" : "none";

/** `published` is epoch seconds; in a listing it is itself an estimate from "3 days ago". */
const publishedMs = (v: unknown): number | null => {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return null;
  const ms = Math.round(n * 1000);
  return ms >= Date.UTC(2005, 3, 23) && ms <= Date.now() + 86_400_000 ? ms : null;
};

function toMeta(v: unknown): VideoMeta | null {
  if (!isObj(v)) return null;
  const id = typeof v.videoId === "string" ? v.videoId : "";
  if (!isYoutubeVideoId(id)) return null;
  const len = Number(v.lengthSeconds);
  return {
    id,
    title: str(v.title) ?? id,
    durationMs: Number.isFinite(len) && len >= 0 ? Math.round(len * 1000) : null,
    uploadedAt: publishedMs(v.published),
    liveStatus: liveOf(v),
  };
}

export function createInvidious(deps: InvidiousDeps): YoutubeBackend {
  function origin(): string {
    const b = deps.baseUrl();
    if (!b) throw new YoutubeBackendError("misconfigured", "no Invidious address is set");
    return b;
  }

  /** GET a JSON API path (never a user-supplied URL: the path is built from validated ids). */
  async function api(path: string, purpose: "youtube" = "youtube"): Promise<unknown> {
    const o = origin();
    let res: Awaited<ReturnType<SafeFetch>>;
    try {
      res = await deps.fetchFor(o)({
        url: `${o}${path}`,
        purpose,
        maxBytes: API_MAX_BYTES,
        totalTimeoutMs: 30_000,
        maxRedirects: 0,
        decode: true,
        keepErrorBody: true,
        headers: { accept: "application/json" },
      });
    } catch (e) {
      throw fromFetch(e);
    }
    const chunks: Buffer[] = [];
    try {
      for await (const c of res.body) chunks.push(c as Buffer);
    } catch (e) {
      throw fromFetch(e);
    }
    const text = Buffer.concat(chunks).toString("utf8");
    let json: unknown = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    const ra = Number(res.headers["retry-after"]);
    if (res.status !== 200) {
      const msg = isObj(json) && typeof json.error === "string" ? json.error : "";
      throw classifyApiError(res.status, msg, Number.isFinite(ra) ? ra : undefined);
    }
    if (isObj(json) && typeof json.error === "string") throw classifyApiError(200, json.error);
    if (json === null)
      throw new YoutubeBackendError("list_failed", "the instance did not answer JSON");
    return json;
  }

  function fromFetch(e: unknown): YoutubeBackendError {
    if (e instanceof YoutubeBackendError) return e;
    if (e instanceof FetchError) {
      if (e.code === "too_large") return new YoutubeBackendError("too_large", "response too large");
      if (e.code === "blocked_url" || e.code === "blocked_address") {
        return new YoutubeBackendError(
          "misconfigured",
          "this server may not connect to that Invidious address (SB_PODCAST_ALLOW_HOSTS)",
        );
      }
      if (e.code === "timeout") return new YoutubeBackendError("timeout", "the instance timed out");
    }
    return new YoutubeBackendError("network", "the instance could not be reached");
  }

  const enc = encodeURIComponent;

  async function channelInfo(id: string, o: string) {
    const j = await api(`/api/v1/channels/${enc(id)}`);
    if (!isObj(j)) throw new YoutubeBackendError("list_failed", "unexpected channel answer");
    return {
      title: str(j.author, 200) ?? id,
      handle:
        typeof j.channelHandle === "string" && /^@[A-Za-z0-9._-]{3,30}$/.test(j.channelHandle)
          ? j.channelHandle
          : null,
      cover: pickThumb(j.authorThumbnails, o),
    };
  }

  return {
    id: "invidious",

    async resolveSource(input: ParsedYoutubeInput): Promise<ResolvedSource> {
      const o = origin();
      if (input.kind === "playlist") {
        const j = await api(`/api/v1/playlists/${enc(input.id)}`);
        if (!isObj(j)) throw new YoutubeBackendError("list_failed", "unexpected playlist answer");
        return {
          kind: "playlist",
          id: input.id,
          title: str(j.title, 200) ?? input.id,
          handle: null,
          coverUrl: pickThumb([{ url: j.playlistThumbnail }], o),
        };
      }
      let id: string;
      if (input.kind === "channel") id = input.id;
      else {
        const r = await api(
          `/api/v1/resolveurl?url=${enc(`https://www.youtube.com/${input.handle}`)}`,
        );
        const ucid = isObj(r) ? r.ucid : null;
        if (typeof ucid !== "string" || !/^UC[A-Za-z0-9_-]{22}$/.test(ucid)) {
          throw new YoutubeBackendError("list_failed", "could not resolve the channel");
        }
        id = ucid;
      }
      const info = await channelInfo(id, o);
      return {
        kind: "channel",
        id,
        title: info.title,
        handle: input.kind === "handle" ? input.handle : info.handle,
        coverUrl: info.cover,
      };
    },

    async listVideos(src: { kind: YoutubeKind; id: string }, opts: { limit: number }) {
      const out: VideoMeta[] = [];
      const seen = new Set<string>();
      const push = (list: unknown) => {
        if (!Array.isArray(list)) return;
        for (const v of list) {
          const m = toMeta(v);
          if (m && !seen.has(m.id)) {
            seen.add(m.id);
            out.push(m);
          }
        }
      };
      if (src.kind === "playlist") {
        for (let page = 1; page <= MAX_PAGES && out.length < opts.limit; page++) {
          const j = await api(`/api/v1/playlists/${enc(src.id)}?page=${page}`);
          const before = out.length;
          push(isObj(j) ? j.videos : null);
          if (out.length === before) break;
        }
      } else {
        // The channel's videos tab: Shorts are a separate tab, so they are not here (and anything
        // that still is one is dropped by the shared duration rule).
        let continuation: string | null = null;
        for (let page = 0; page < MAX_PAGES && out.length < opts.limit; page++) {
          const q: string = continuation ? `?continuation=${enc(continuation)}` : "";
          const j = await api(`/api/v1/channels/${enc(src.id)}/videos${q}`);
          const before = out.length;
          continuation = null;
          if (Array.isArray(j)) push(j);
          else if (isObj(j)) {
            push(j.videos);
            continuation = typeof j.continuation === "string" ? j.continuation : null;
          }
          if (out.length === before || !continuation) break;
        }
      }
      return out.slice(0, opts.limit);
    },

    async acquireAudio(job: AcquireJob, dir: string): Promise<AcquireResult> {
      if (!isYoutubeVideoId(job.videoId)) throw new YoutubeBackendError("misconfigured", "bad id");
      const o = origin();
      const v = await api(`/api/v1/videos/${enc(job.videoId)}?local=true`);
      if (!isObj(v)) throw new YoutubeBackendError("list_failed", "unexpected video answer");
      if (v.liveNow === true || v.isUpcoming === true) {
        throw new YoutubeBackendError("live_not_ended", "live or upcoming");
      }
      const len = Number(v.lengthSeconds);
      if (job.maxMinutes !== null && Number.isFinite(len) && len > job.maxMinutes * 60) {
        throw new YoutubeBackendError("too_long", "over the length limit");
      }
      const formats = Array.isArray(v.adaptiveFormats) ? v.adaptiveFormats.filter(isObj) : [];
      // Audio-only adaptive formats: AAC in MP4 first, then Opus in WebM, best bitrate in each.
      const audio = formats.filter(
        (f) =>
          typeof f.type === "string" && f.type.startsWith("audio/") && typeof f.url === "string",
      );
      const rank = (f: Json) =>
        String(f.type).startsWith("audio/mp4") ? 0 : /webm/.test(String(f.type)) ? 1 : 2;
      audio.sort(
        (a, b) => rank(a) - rank(b) || (Number(b.bitrate) || 0) - (Number(a.bitrate) || 0),
      );
      const pick = audio[0];
      if (!pick) throw new YoutubeBackendError("no_audio", "no audio-only format");
      const mp4 = String(pick.type).startsWith("audio/mp4");
      const clen = Number(pick.clen);
      if (Number.isFinite(clen) && clen > job.maxBytes) {
        throw new YoutubeBackendError("too_large", "audio over the size cap");
      }
      // The stream URL must point back at the instance; `local=true` makes it so. Anything else is
      // refused here, and `safeFetch` is bound to the host in any case.
      let url: URL;
      try {
        url = new URL(String(pick.url), o);
      } catch {
        throw new YoutubeBackendError("no_audio", "unusable stream address");
      }
      if (url.origin !== o)
        throw new YoutubeBackendError("no_audio", "stream is not on the instance");
      url.searchParams.set("local", "true");
      let res: Awaited<ReturnType<SafeFetch>>;
      try {
        res = await deps.fetchFor(o)({
          url: url.toString(),
          purpose: "youtube_media",
          maxBytes: job.maxBytes,
          decode: false,
          maxRedirects: 0,
          ...deps.mediaLimits,
        });
      } catch (e) {
        throw fromFetch(e);
      }
      if (res.status !== 200 && res.status !== 206) {
        res.destroy();
        throw classifyApiError(res.status, "");
      }
      const ext = mp4 ? "m4a" : "webm";
      const path = join(dir, `${job.videoId}.${ext}`);
      try {
        await pipeline(res.body, createWriteStream(path));
      } catch (e) {
        throw fromFetch(e);
      }
      const uploadedAt = publishedMs(v.published);
      return { kind: "file", path, ext, uploadedAt };
    },

    async status(): Promise<BackendStatus> {
      const base = deps.baseUrl();
      if (!base) {
        return {
          id: "invidious",
          available: false,
          reason: "No Invidious address is set.",
          version: null,
        };
      }
      try {
        const j = await api("/api/v1/stats");
        const sw = isObj(j) && isObj(j.software) ? str(j.software.version, 60) : null;
        return { id: "invidious", available: true, reason: null, version: sw };
      } catch (e) {
        const code = e instanceof YoutubeBackendError ? e.code : "network";
        return {
          id: "invidious",
          available: false,
          reason:
            code === "misconfigured"
              ? "The instance has its API turned off, or this server may not reach it."
              : "The instance can't be reached.",
          version: null,
        };
      }
    },
  };
}
