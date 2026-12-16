/**
 * Parsing of what a member types into the add-podcast flow (YOUTUBE-ADSKIP-SPEC 9.2). Our own parser,
 * never a subprocess: the result is a kind plus a validated id, and URLs given to yt-dlp are rebuilt
 * from those (see `sourceUrl`). Nothing here touches the network.
 */

export type YoutubeKind = "channel" | "playlist";

export type ParsedYoutubeInput =
  | { kind: "channel"; id: string }
  | { kind: "handle"; handle: string }
  | { kind: "playlist"; id: string };

export type InputErrorCode =
  | "youtube_input_invalid"
  | "youtube_video_not_supported"
  | "youtube_list_not_supported"
  | "youtube_host_not_supported";

export class YoutubeInputError extends Error {
  constructor(
    readonly code: InputErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "YoutubeInputError";
  }
}

const HOSTS = new Set(["youtube.com", "www.youtube.com", "m.youtube.com", "youtu.be"]);
const CHANNEL_ID = /^UC[A-Za-z0-9_-]{22}$/;
const PLAYLIST_ID = /^(?:PL|UU|OLAK5uy_)[A-Za-z0-9_-]{10,60}$/;
const HANDLE = /^@[A-Za-z0-9._-]{3,30}$/;
const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;

export const isYoutubeVideoId = (v: string): boolean => VIDEO_ID.test(v);
export const isChannelId = (v: string): boolean => CHANNEL_ID.test(v);
export const isPlaylistId = (v: string): boolean => PLAYLIST_ID.test(v);
export const isHandle = (v: string): boolean => HANDLE.test(v);

function playlistOrRefuse(list: string): ParsedYoutubeInput {
  // Mix/radio lists and the private Liked / Watch Later lists never make a subscribable source.
  if (/^(RD|LL|WL|FL)/.test(list)) {
    throw new YoutubeInputError(
      "youtube_list_not_supported",
      "Mixes, Liked videos and Watch Later can't be followed. Use a channel or a public playlist.",
    );
  }
  if (!PLAYLIST_ID.test(list)) {
    throw new YoutubeInputError(
      "youtube_input_invalid",
      "That doesn't look like a YouTube address.",
    );
  }
  return { kind: "playlist", id: list };
}

export function parseYoutubeInput(raw: string): ParsedYoutubeInput {
  const text = raw.trim();
  const invalid = () =>
    new YoutubeInputError("youtube_input_invalid", "That doesn't look like a YouTube address.");
  if (text.length === 0 || text.length > 2048) throw invalid();
  if (text.startsWith("@")) {
    if (!HANDLE.test(text)) throw invalid();
    return { kind: "handle", handle: text };
  }
  let u: URL;
  try {
    u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`);
  } catch {
    throw invalid();
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") throw invalid();
  const host = u.hostname.toLowerCase();
  if (!HOSTS.has(host)) {
    throw new YoutubeInputError("youtube_host_not_supported", "That isn't a YouTube address.");
  }
  const list = u.searchParams.get("list");
  const parts = u.pathname.split("/").filter(Boolean);
  if (host === "youtu.be") {
    if (list) return playlistOrRefuse(list);
    throw new YoutubeInputError(
      "youtube_video_not_supported",
      "That is a single video. Add its channel or a playlist instead.",
    );
  }
  if (parts[0] === "playlist") {
    if (!list) throw invalid();
    return playlistOrRefuse(list);
  }
  if (parts[0] === "channel" && parts[1]) {
    if (!CHANNEL_ID.test(parts[1])) throw invalid();
    return { kind: "channel", id: parts[1] };
  }
  if (parts[0]?.startsWith("@")) {
    let handle: string;
    try {
      handle = decodeURIComponent(parts[0]);
    } catch {
      throw invalid();
    }
    if (!HANDLE.test(handle)) throw invalid();
    return { kind: "handle", handle };
  }
  if (parts[0] === "watch" || parts[0] === "shorts" || parts[0] === "live") {
    if (list && parts[0] === "watch") return playlistOrRefuse(list);
    throw new YoutubeInputError(
      "youtube_video_not_supported",
      "That is a single video. Add its channel or a playlist instead.",
    );
  }
  throw invalid();
}

/**
 * The page yt-dlp lists. A channel is listed from its `/videos` tab, never from the channel RSS
 * feed, because the feed includes Shorts and the tab does not.
 */
export function sourceUrl(kind: YoutubeKind, id: string): string {
  if (kind === "channel") {
    if (!CHANNEL_ID.test(id)) throw new Error("bad channel id");
    return `https://www.youtube.com/channel/${id}/videos`;
  }
  if (!PLAYLIST_ID.test(id)) throw new Error("bad playlist id");
  return `https://www.youtube.com/playlist?list=${id}`;
}

export const handleUrl = (handle: string): string => {
  if (!HANDLE.test(handle)) throw new Error("bad handle");
  return `https://www.youtube.com/${handle}/videos`;
};

export const watchUrl = (videoId: string): string => {
  if (!VIDEO_ID.test(videoId)) throw new Error("bad video id");
  return `https://www.youtube.com/watch?v=${videoId}`;
};
