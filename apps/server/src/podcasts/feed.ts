/**
 * RSS 2.0 podcast feed parser (phase 4 spec 4a.5). Pure: text in, plain object out, no I/O.
 *
 * Safety: entity processing is off in `fast-xml-parser`, and before parsing the text is rejected
 * when it contains `<!DOCTYPE` or `<!ENTITY` (so no XXE and no billion-laughs), exceeds the size
 * cap, has too many elements or nests deeper than 100 (a linear pre-scan; the parser's own tree
 * walk is recursive). The parser never fetches anything. Every field is data: it is capped,
 * NUL-stripped and later bound as a SQL parameter, never interpolated.
 */
import { createHash } from "node:crypto";
import { XMLParser } from "fast-xml-parser";
import { checkUrlSyntax } from "./ssrf.js";

export class FeedParseError extends Error {
  constructor(
    readonly code: "not_a_feed" | "feed_too_large",
    message: string,
  ) {
    super(message);
    this.name = "FeedParseError";
  }
}

export interface ParsedEpisode {
  guid: string;
  title: string;
  description: string | null;
  /** Epoch ms, clamped to at most one day in the future; null when the feed gave none. */
  pubDate: number | null;
  durationMs: number | null;
  season: number | null;
  number: number | null;
  episodeType: "full" | "trailer" | "bonus";
  explicit: boolean;
  enclosureUrl: string;
  enclosureType: string | null;
  enclosureSize: number | null;
  mediaKind: "audio" | "video";
}

export interface ParsedFeed {
  title: string;
  author: string | null;
  description: string | null;
  language: string | null;
  siteUrl: string | null;
  explicit: boolean;
  coverUrl: string | null;
  /** `<ttl>` in minutes. */
  ttlMinutes: number | null;
  episodes: ParsedEpisode[];
  /** Items skipped for an unsupported enclosure type (counted, not just the kept warnings). */
  unsupported: number;
  /** At most 20 distinct warnings. */
  warnings: string[];
  /** Items seen in the feed, playable or not. */
  itemCount: number;
  /** XML elements in the document (counted before parsing). */
  elementCount?: number;
  /** Wall time of the parse, milliseconds (it blocks the event loop). */
  parseMs?: number;
}

export interface ParseOptions {
  maxBytes: number;
  maxEpisodes: number;
  /** Fails the parse when the document has more elements. Default `MAX_ELEMENTS`. */
  maxElements?: number;
  now: number;
}

export const MAX_DEPTH = 100;
/** Default element cap; `SB_PODCAST_MAX_FEED_ELEMENTS` overrides it. */
export const MAX_ELEMENTS = 400_000;
const DAY = 86_400_000;
const TEXT_CAP = 4000;
const TITLE_CAP = 500;
const MAX_WARNINGS = 20;

/**
 * Linear scan of the element structure. Throws `not_a_feed` for runaway depth or element count.
 * Returns the element count.
 */
export function scanStructure(text: string, maxElements = MAX_ELEMENTS): number {
  let depth = 0;
  let elements = 0;
  let i = 0;
  const n = text.length;
  while (i < n) {
    const lt = text.indexOf("<", i);
    if (lt === -1) return elements;
    if (text.startsWith("<!--", lt)) {
      const end = text.indexOf("-->", lt + 4);
      if (end === -1) return elements;
      i = end + 3;
      continue;
    }
    if (text.startsWith("<![CDATA[", lt)) {
      const end = text.indexOf("]]>", lt + 9);
      if (end === -1) return elements;
      i = end + 3;
      continue;
    }
    if (text[lt + 1] === "?" || text[lt + 1] === "!") {
      const end = text.indexOf(">", lt + 2);
      if (end === -1) return elements;
      i = end + 1;
      continue;
    }
    // A tag: find its closing `>` outside quoted attribute values.
    let j = lt + 1;
    let quote = "";
    while (j < n) {
      const c = text[j] as string;
      if (quote) {
        if (c === quote) quote = "";
      } else if (c === '"' || c === "'") quote = c;
      else if (c === ">") break;
      j++;
    }
    if (j >= n) return elements;
    const closing = text[lt + 1] === "/";
    const selfClosing = text[j - 1] === "/" && !quote;
    if (closing) depth = Math.max(0, depth - 1);
    else {
      elements++;
      if (elements > maxElements) throw new FeedParseError("not_a_feed", "too many elements");
      if (!selfClosing) {
        depth++;
        if (depth > MAX_DEPTH) throw new FeedParseError("not_a_feed", "nesting too deep");
      }
    }
    i = j + 1;
  }
  return elements;
}

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  textNodeName: "#text",
  processEntities: false,
  htmlEntities: false,
  parseTagValue: false,
  parseAttributeValue: false,
  trimValues: true,
  removeNSPrefix: false,
  allowBooleanAttributes: false,
  isArray: (name) => name === "item",
});

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const own = (o: Json, k: string): unknown => (Object.hasOwn(o, k) ? o[k] : undefined);
const first = (v: unknown): unknown => (Array.isArray(v) ? v[0] : v);

/** Text of an element: a string, the `#text` of an element with attributes, or the first of many. */
function txt(v: unknown): string | null {
  const x = first(v);
  if (typeof x === "string") return x;
  if (typeof x === "number") return String(x);
  if (isObj(x)) {
    const t = own(x, "#text");
    if (typeof t === "string") return t;
  }
  return null;
}

const attr = (v: unknown, name: string): string | null => {
  const x = first(v);
  if (!isObj(x)) return null;
  const a = own(x, `@_${name}`);
  return typeof a === "string" ? a : null;
};

const NAMED: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

/** Decode the XML basics and numeric references by hand (the parser's entity engine is off). */
export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-fA-F]{1,6}|#\d{1,7}|[a-zA-Z]{2,6});/g, (m, body: string) => {
    if (body.startsWith("#")) {
      const code =
        body[1] === "x" || body[1] === "X"
          ? Number.parseInt(body.slice(2), 16)
          : Number.parseInt(body.slice(1), 10);
      if (!Number.isFinite(code) || code < 1 || code > 0x10ffff) return "";
      if (code >= 0xd800 && code <= 0xdfff) return "";
      return String.fromCodePoint(code);
    }
    return NAMED[body.toLowerCase()] ?? m;
  });
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping control characters is the point
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;

/** NUL and control characters out, then trim and cap (by characters, not splitting a surrogate). */
export function cleanText(s: string, cap: number): string {
  const t = s.replace(CONTROL, "").trim();
  if (t.length <= cap) return t;
  const cut = t.slice(0, cap);
  const last = cut.charCodeAt(cut.length - 1);
  return (last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut).trim();
}

/**
 * Declared enclosure type, reduced to a bare lowercase `type/subtype` (parameters dropped).
 * Anything with control characters or outside the token charset is rejected, so the value is
 * always safe to put in a response header.
 */
export function cleanEnclosureType(raw: string | null): string | null {
  if (!raw) return null;
  const base = (raw.split(";")[0] ?? "").trim().toLowerCase();
  return /^[a-z0-9][a-z0-9.+-]{0,60}\/[a-z0-9][a-z0-9.+-]{0,60}$/.test(base) ? base : null;
}

/** Plain text from a title-like field. */
function plain(v: unknown, cap: number): string | null {
  const s = txt(v);
  if (s === null) return null;
  const out = cleanText(decodeEntities(s.slice(0, cap * 8)).replace(/\s+/g, " "), cap);
  return out === "" ? null : out;
}

/** Raw input is cut to this multiple of the output cap before any scanning. */
const RAW_FACTOR = 8;

const BLOCK_END = new Set(["p", "div", "li", "tr", "h1", "h2", "h3", "h4", "h5", "h6"]);

/**
 * Linear tag stripper (no backtracking regexes). Drops script/style blocks, turns block ends and
 * <br> into newlines and <li> into a bullet. A "<" with no later ">" is kept as text.
 */
function stripTags(s: string): string {
  const lower = s.toLowerCase();
  const canLower = lower.length === s.length;
  const out: string[] = [];
  // Once a closing marker is known to be absent it is never searched for again.
  const noClose = new Set<string>();
  let i = 0;
  let textFrom = 0;
  while (i < s.length) {
    const lt = s.indexOf("<", i);
    if (lt === -1) break;
    const gt = s.indexOf(">", lt + 1);
    if (gt === -1) break; // no later ">" anywhere: the rest is text
    out.push(s.slice(textFrom, lt));
    let m = lt + 1;
    while (m < gt && s.charCodeAt(m) === 47) m++; // leading "/"
    let e = m;
    while (e < gt && /[a-zA-Z0-9]/.test(s[e] as string)) e++;
    const name = s.slice(m, e).toLowerCase();
    const closing = m > lt + 1;
    i = gt + 1;
    if (!closing && canLower && (name === "script" || name === "style") && !noClose.has(name)) {
      const marker = `</${name}`;
      const at = lower.indexOf(marker, i);
      if (at === -1) {
        noClose.add(name);
      } else {
        const end = s.indexOf(">", at + marker.length);
        i = end === -1 ? s.length : end + 1;
        textFrom = i;
        continue;
      }
    }
    if (name === "br" || (closing && BLOCK_END.has(name))) out.push("\n");
    else if (!closing && name === "li") out.push("• ");
    textFrom = i;
  }
  out.push(s.slice(textFrom));
  return out.join("");
}

/** HTML (escaped or CDATA) to plain text, capped. */
export function htmlToText(raw: string, cap = TEXT_CAP): string {
  let s = decodeEntities(raw.length > cap * RAW_FACTOR ? raw.slice(0, cap * RAW_FACTOR) : raw);
  if (/<[a-zA-Z!/]/.test(s)) {
    s = decodeEntities(stripTags(s));
  }
  s = s
    .replace(/[ \t\f\v ]+/g, " ")
    .replace(/ ?\n ?/g, "\n")
    .replace(/\n{3,}/g, "\n\n");
  return cleanText(s, cap);
}

function body(v: unknown): string | null {
  const s = txt(v);
  if (s === null) return null;
  const out = htmlToText(s);
  return out === "" ? null : out;
}

export function parseDuration(s: string | null): number | null {
  if (!s) return null;
  const t = s.trim();
  const parts = t.split(":");
  if (parts.length > 3 || parts.length === 0) return null;
  if (!parts.every((p, i) => (i === parts.length - 1 ? /^\d+(\.\d+)?$/ : /^\d+$/).test(p))) {
    return null;
  }
  const nums = parts.map(Number);
  let seconds = 0;
  for (const x of nums) seconds = seconds * 60 + x;
  if (!Number.isFinite(seconds) || seconds <= 0 || seconds > 7 * 86_400) return null;
  return Math.round(seconds * 1000);
}

export function parseDate(s: string | null, now: number): number | null {
  if (!s) return null;
  const t = Date.parse(s.trim());
  if (!Number.isFinite(t) || t < 0) return null;
  return Math.min(t, now + DAY);
}

const toInt = (s: string | null): number | null => {
  if (!s || !/^\d{1,9}$/.test(s.trim())) return null;
  return Number(s.trim());
};

const AUDIO_EXT = new Set(["mp3", "m4a", "aac", "ogg", "oga", "opus", "flac", "wav"]);
const VIDEO_TYPES = new Set(["video/mp4", "video/x-m4v", "video/m4v"]);
const HLS_TYPES = new Set(["application/vnd.apple.mpegurl", "application/x-mpegurl"]);

export type EnclosureClass = "audio" | "video" | "hls" | "unsupported";

/** Media kind of an enclosure from its declared type and URL path. */
export function classifyEnclosure(type: string | null, url: URL): EnclosureClass {
  const mime = (type ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  const ext = /\.([a-z0-9]+)$/.exec(url.pathname.toLowerCase())?.[1] ?? "";
  if (HLS_TYPES.has(mime) || ext === "m3u8") return "hls";
  if (VIDEO_TYPES.has(mime)) return "video";
  const untyped =
    mime === "" || mime === "application/octet-stream" || mime === "binary/octet-stream";
  if (untyped && (ext === "mp4" || ext === "m4v")) return "video";
  if (mime.startsWith("audio/") || AUDIO_EXT.has(ext)) return "audio";
  return "unsupported";
}

const truthy = (s: string | null): boolean =>
  s !== null && ["yes", "true", "explicit"].includes(s.trim().toLowerCase());

function safeHttpUrl(raw: string | null): string | null {
  if (!raw) return null;
  const r = checkUrlSyntax(raw.trim());
  return r.ok ? r.url.href : null;
}

export function parseFeed(text: string, opts: ParseOptions): ParsedFeed {
  if (Buffer.byteLength(text, "utf8") > opts.maxBytes) {
    throw new FeedParseError("feed_too_large", "feed exceeds the size cap");
  }
  const src = text.replace(/^﻿/, "");
  if (/<!\s*(DOCTYPE|ENTITY)/i.test(src)) {
    throw new FeedParseError("not_a_feed", "DTDs and entities are not accepted");
  }
  const t0 = performance.now();
  const elementCount = scanStructure(src, opts.maxElements ?? MAX_ELEMENTS);
  let root: unknown;
  try {
    root = parser.parse(src);
  } catch {
    throw new FeedParseError("not_a_feed", "not well-formed XML");
  }
  if (!isObj(root)) throw new FeedParseError("not_a_feed", "not an RSS feed");
  const rss = own(root, "rss");
  const channelRaw = isObj(rss) ? first(own(rss, "channel")) : undefined;
  if (!isObj(channelRaw)) throw new FeedParseError("not_a_feed", "not an RSS 2.0 feed");
  const ch = channelRaw;
  const title = plain(own(ch, "title"), TITLE_CAP);
  if (!title) throw new FeedParseError("not_a_feed", "the feed has no title");

  const warnings: string[] = [];
  const warn = (w: string) => {
    if (warnings.length < MAX_WARNINGS && !warnings.includes(w)) warnings.push(w);
  };
  let unsupported = 0;

  const ttlRaw = toInt(txt(own(ch, "ttl")));
  const itemsRaw = own(ch, "item");
  const items = Array.isArray(itemsRaw) ? itemsRaw : itemsRaw === undefined ? [] : [itemsRaw];
  const seen = new Set<string>();
  const episodes: ParsedEpisode[] = [];

  for (const it of items) {
    if (!isObj(it)) continue;
    const enc = first(own(it, "enclosure"));
    const encUrlRaw = attr(enc, "url")?.trim();
    if (!encUrlRaw) continue; // no enclosure: not an episode
    const syn = checkUrlSyntax(decodeEntities(encUrlRaw));
    if (!syn.ok) {
      warn("invalid enclosure url");
      continue;
    }
    const encType = attr(enc, "type")?.trim() || null;
    const klass = classifyEnclosure(encType, syn.url);
    if (klass === "hls" || klass === "unsupported") {
      unsupported++;
      warn("unsupported enclosure type");
      continue;
    }
    const enclosureUrl = syn.url.href;
    let guid = cleanText(decodeEntities(txt(own(it, "guid")) ?? ""), 500);
    if (guid === "") guid = createHash("sha256").update(enclosureUrl).digest("hex");
    if (seen.has(guid)) continue;
    seen.add(guid);
    const lengthRaw = attr(enc, "length");
    const size = lengthRaw && /^\d{1,15}$/.test(lengthRaw.trim()) ? Number(lengthRaw.trim()) : null;
    const typeRaw = txt(own(it, "itunes:episodeType"))?.trim().toLowerCase();
    episodes.push({
      guid,
      title: plain(own(it, "title"), TITLE_CAP) ?? "Untitled",
      description:
        body(own(it, "content:encoded")) ??
        body(own(it, "description")) ??
        body(own(it, "itunes:summary")),
      pubDate: parseDate(txt(own(it, "pubDate")) ?? txt(own(it, "dc:date")), opts.now),
      durationMs: parseDuration(txt(own(it, "itunes:duration"))),
      season: toInt(txt(own(it, "itunes:season"))),
      number: toInt(txt(own(it, "itunes:episode"))),
      episodeType: typeRaw === "trailer" || typeRaw === "bonus" ? typeRaw : "full",
      explicit: truthy(txt(own(it, "itunes:explicit"))),
      enclosureUrl,
      enclosureType: cleanEnclosureType(encType),
      enclosureSize: size,
      mediaKind: klass,
    });
  }

  // Newest kept when a feed is larger than the cap.
  let kept = episodes;
  if (episodes.length > opts.maxEpisodes) {
    kept = [...episodes]
      .sort((a, b) => (b.pubDate ?? opts.now) - (a.pubDate ?? opts.now))
      .slice(0, opts.maxEpisodes);
    warn("feed truncated to the newest episodes");
  }

  const cover =
    attr(own(ch, "itunes:image"), "href") ??
    txt(isObj(first(own(ch, "image"))) ? own(first(own(ch, "image")) as Json, "url") : undefined);
  const desc = body(own(ch, "description")) ?? body(own(ch, "itunes:summary"));

  return {
    title,
    author:
      plain(own(ch, "itunes:author"), TITLE_CAP) ?? plain(own(ch, "managingEditor"), TITLE_CAP),
    description: desc,
    language: plain(own(ch, "language"), 35),
    siteUrl: safeHttpUrl(
      txt(own(ch, "link")) !== null ? decodeEntities(txt(own(ch, "link")) as string) : null,
    ),
    explicit: truthy(txt(own(ch, "itunes:explicit"))),
    coverUrl: safeHttpUrl(cover !== null ? decodeEntities(cover) : null),
    ttlMinutes: ttlRaw !== null && ttlRaw > 0 ? ttlRaw : null,
    episodes: kept,
    unsupported,
    warnings,
    itemCount: items.length,
    elementCount,
    parseMs: performance.now() - t0,
  };
}
