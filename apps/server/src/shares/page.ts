/**
 * The public page of a shared clip (SHARES-SPEC 5): server-rendered, no JavaScript. Every piece of
 * library text (titles come from file tags and feeds) goes through `esc` before it is in the markup.
 */
import { createHash } from "node:crypto";

const KIND_LABEL: Record<string, string> = {
  track: "Song",
  episode: "Podcast episode",
  book: "Audiobook",
  sermon: "Sermon",
};

export const esc = (s: string): string => s.replace(/[&<>"'`]/g, (c) => `&#${c.charCodeAt(0)};`);

// Same dark palette, card and font stack as the web app (apps/web/src/app.css), light on request.
const STYLE = `
:root{color-scheme:dark light;--bg:#0f1014;--surface:#1a1c22;--border:#2a2d35;--text:#f2f3f5;--muted:#a7adb8;--accent:#f5b041}
@media (prefers-color-scheme:light){:root{--bg:#f1f1f1;--surface:#fff;--border:#e0e0e0;--text:#212121;--muted:#616161;--accent:#c2570c}}
*{box-sizing:border-box}
html{background:var(--bg);-webkit-text-size-adjust:100%}
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:16px;background:var(--bg);color:var(--text);font:16px/1.4 "Inter Variable",Inter,system-ui,sans-serif}
main{width:100%;max-width:380px;background:var(--surface);border:1px solid var(--border);border-radius:12px;padding:20px;text-align:center}
.cover{display:block;width:100%;max-width:260px;aspect-ratio:1;object-fit:cover;margin:0 auto 16px;border-radius:8px;background:var(--border)}
.kind{margin:0 0 4px;color:var(--accent);font-size:13px;font-weight:600;letter-spacing:.04em;text-transform:uppercase}
h1{margin:0 0 4px;font-size:20px;line-height:1.25;overflow-wrap:anywhere}
.sub{margin:0 0 4px;color:var(--muted);overflow-wrap:anywhere}
.len{margin:0 0 16px;color:var(--muted);font-size:14px}
audio{display:block;width:100%;margin:0 0 16px}
.foot{margin:0;color:var(--muted);font-size:13px}
`.trim();

const STYLE_HASH = `'sha256-${createHash("sha256").update(STYLE).digest("base64")}'`;

/** Headers of every public share page and error page (no-index, no referrer, locked-down CSP). */
export const PAGE_HEADERS: Record<string, string> = {
  "content-security-policy": `default-src 'none'; img-src 'self'; media-src 'self'; style-src ${STYLE_HASH}; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
  "x-robots-tag": "noindex",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "cache-control": "no-store",
};

const head = (title: string, extra = "") =>
  `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>${esc(title)}</title>
${extra}<style>${STYLE}</style>
</head>
`;

/** "45 seconds", "1 minute 5 seconds". */
export function lengthText(ms: number): string {
  const total = Math.max(1, Math.round(ms / 1000));
  const m = Math.floor(total / 60);
  const s = total % 60;
  const part = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;
  if (m === 0) return part(s, "second");
  return s === 0 ? part(m, "minute") : `${part(m, "minute")} ${part(s, "second")}`;
}

export interface PageView {
  token: string;
  kind: string;
  title: string;
  subtitle: string | null;
  lengthMs: number;
  /** Absolute origin for the og: URLs, or null (then they are left out). */
  origin: string | null;
}

export function renderSharePage(v: PageView): string {
  const kind = KIND_LABEL[v.kind] ?? "Audio";
  const len = lengthText(v.lengthMs);
  // "A 45-second clip" for one unit, "A clip of 1 minute 5 seconds" otherwise.
  const description = /^\d+ (second|minute)s?$/.test(len)
    ? `A ${len.replace(/ (second|minute)s?$/, "-$1")} clip`
    : `A clip of ${len}`;
  const abs = (p: string) => (v.origin ? `${v.origin}/s/${v.token}${p}` : null);
  const og: string[] = [
    `<meta property="og:title" content="${esc(v.title)}">`,
    `<meta property="og:description" content="${esc(description)}">`,
    `<meta property="og:type" content="${v.kind === "track" ? "music.song" : "website"}">`,
    `<meta property="og:site_name" content="SoundBucket">`,
    `<meta name="twitter:card" content="summary">`,
  ];
  const img = abs("/cover");
  const audio = abs("/audio");
  if (img) og.push(`<meta property="og:image" content="${esc(img)}">`);
  if (audio) {
    og.push(
      `<meta property="og:audio" content="${esc(audio)}">`,
      `<meta property="og:audio:type" content="audio/mp4">`,
    );
  }
  const t = encodeURIComponent(v.token);
  return `${head(v.title, `${og.join("\n")}\n`)}<body>
<main>
<img class="cover" src="./${t}/cover" alt="" width="260" height="260">
<p class="kind">${esc(kind)}</p>
<h1>${esc(v.title)}</h1>
${v.subtitle ? `<p class="sub">${esc(v.subtitle)}</p>\n` : ""}<p class="len">${esc(description)}</p>
<audio controls preload="metadata" src="./${t}/audio">Your browser cannot play this clip.</audio>
<p class="foot">Shared with SoundBucket</p>
</main>
</body>
</html>
`;
}

/** The same body for an unknown, expired, revoked or otherwise dead link. */
export function renderEndedPage(): string {
  return `${head("Link ended")}<body>
<main>
<h1>This link has ended</h1>
<p class="sub">The clip is no longer available.</p>
<p class="foot">SoundBucket</p>
</main>
</body>
</html>
`;
}

/** A small placeholder cover (a note on the card colour) for targets without art. */
export const PLACEHOLDER_COVER = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256"><rect width="256" height="256" fill="#1e2027"/><path d="M164 64v92a28 28 0 1 1-12-23V88l-48 10v70a28 28 0 1 1-12-23V84z" fill="#f5b041"/></svg>`;
