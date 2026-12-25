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
main.pl{max-width:560px;text-align:left}
main.pl .cover,main.pl .kind,main.pl h1,main.pl .sub,main.pl .len,main.pl .foot{text-align:center}
ol{list-style:none;margin:0 0 16px;padding:0}
li{padding:10px 8px;border-top:1px solid var(--border);border-radius:6px}
li.on{background:var(--bg);box-shadow:inset 3px 0 0 var(--accent)}
.row{display:flex;gap:10px;align-items:baseline}
.n{flex:none;width:2em;color:var(--muted);font-size:14px;text-align:right;font-variant-numeric:tabular-nums}
.tt{flex:1;min-width:0;overflow-wrap:anywhere}
.tt b{display:block;font-weight:600}
.tt i{display:block;color:var(--muted);font-size:14px;font-style:normal}
.d{flex:none;color:var(--muted);font-size:14px;font-variant-numeric:tabular-nums}
li audio{margin:8px 0 0}
li.gone .tt,li.gone .n,li.gone .d{opacity:.55}
li.gone .tt i{font-style:italic}
.ld{display:none;align-items:center;gap:8px;margin:8px 0 0;color:var(--muted);font-size:14px}
main>.ld{justify-content:center;margin:-8px 0 16px}
li>.ld{margin-left:8px}
.wait>.ld{display:flex}
.ld:before{content:"";flex:none;width:14px;height:14px;border-radius:50%;border:2px solid var(--border);border-top-color:var(--accent);animation:turn .9s linear infinite}
@keyframes turn{to{transform:rotate(360deg)}}
@media(prefers-reduced-motion:reduce){.ld:before{animation:none}}
`.trim();

const STYLE_HASH = `'sha256-${createHash("sha256").update(STYLE).digest("base64")}'`;

/**
 * The only script of the public pages (clip and playlist links): shows "Getting the audio ready" while a
 * started player waits for sound, pauses the other players when one starts, starts the next song when one
 * ends, and marks the playing row. No network, no storage, no library text.
 * A player that fails to load after being started (the server is still cutting it) is retried once after 5 seconds.
 * Allowed by the hash of this exact text; change it and the hash follows.
 */
export const PLAYLIST_SCRIPT = `
(function(){
var a=[].slice.call(document.querySelectorAll("audio"));
a.forEach(function(el,i){
var started=false,retried=false,again=false,box=el.parentNode;
function wait(on){if(box)box.classList[on||again?"add":"remove"]("wait")}
el.addEventListener("play",function(){
started=true;
if(el.readyState<3)wait(true);
a.forEach(function(o){if(o!==el)o.pause()});
[].forEach.call(document.querySelectorAll("li.on"),function(li){li.classList.remove("on")});
if(box&&box.tagName==="LI")box.classList.add("on");
});
el.addEventListener("waiting",function(){if(!el.paused)wait(true)});
["playing","pause","ended"].forEach(function(n){el.addEventListener(n,function(){wait(false)})});
el.addEventListener("ended",function(){
var n=a[i+1];
if(n){var p=n.play();if(p&&p.catch)p.catch(function(){})}
});
el.addEventListener("error",function(){
if(!started||retried){again=false;wait(false);return}
retried=again=true;
wait(true);
setTimeout(function(){again=false;el.load();var p=el.play();if(p&&p.catch)p.catch(function(){wait(false)})},5000);
});
});
})();
`.trim();

const SCRIPT_HASH = `'sha256-${createHash("sha256").update(PLAYLIST_SCRIPT).digest("base64")}'`;

/** Headers of the public error page, which has no script (no-index, no referrer, locked-down CSP). */
export const PAGE_HEADERS: Record<string, string> = {
  "content-security-policy": `default-src 'none'; img-src 'self'; media-src 'self'; style-src ${STYLE_HASH}; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
  "x-robots-tag": "noindex",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "cache-control": "no-store",
};

/** The headers of a clip or playlist page: the same, plus the hash of its one script (no `unsafe-inline`). */
export const PLAYLIST_PAGE_HEADERS: Record<string, string> = {
  ...PAGE_HEADERS,
  "content-security-policy": `default-src 'none'; img-src 'self'; media-src 'self'; style-src ${STYLE_HASH}; script-src ${SCRIPT_HASH}; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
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
<p class="ld" role="status">Getting the audio ready…</p>
<p class="foot">Shared with SoundBucket</p>
</main>
<script>${PLAYLIST_SCRIPT}</script>
</body>
</html>
`;
}

/** "3:05", "1:02:03". */
export function clockText(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const sec = String(total % 60).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${sec}` : `${m}:${sec}`;
}

/** "45 sec", "12 min", "1 hr 5 min". */
export function totalText(ms: number): string {
  const mins = Math.max(1, Math.round(ms / 60_000));
  if (ms < 60_000) return `${Math.max(1, Math.round(ms / 1000))} sec`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  if (h === 0) return `${m} min`;
  return m === 0 ? `${h} hr` : `${h} hr ${m} min`;
}

export interface PlaylistPageTrack {
  title: string;
  subtitle: string | null;
  /** Length of the clip people will hear. */
  lengthMs: number;
  available: boolean;
}

export interface PlaylistPageView {
  token: string;
  title: string;
  tracks: PlaylistPageTrack[];
  totalMs: number;
  origin: string | null;
}

/** The playlist page: works without JavaScript; the one inline script only makes it nicer. */
export function renderPlaylistPage(v: PlaylistPageView): string {
  const n = v.tracks.length;
  const count = `${n} ${n === 1 ? "song" : "songs"}`;
  const t = encodeURIComponent(v.token);
  const img = v.origin ? `${v.origin}/s/${v.token}/cover` : null;
  const og = [
    `<meta property="og:title" content="${esc(v.title)}">`,
    `<meta property="og:description" content="${esc(count)}">`,
    `<meta property="og:type" content="music.playlist">`,
    `<meta property="og:site_name" content="SoundBucket">`,
    `<meta name="twitter:card" content="summary">`,
    ...(img ? [`<meta property="og:image" content="${esc(img)}">`] : []),
  ];
  const rows = v.tracks
    .map((tr, i) => {
      // An unavailable song shows nothing of the snapshot (no title, artist or length): numbering stays.
      if (!tr.available) {
        return `<li class="gone"><div class="row"><span class="n">${i + 1}</span><span class="tt"><b>Unavailable song</b></span></div></li>`;
      }
      const head = `<div class="row"><span class="n">${i + 1}</span><span class="tt"><b>${esc(tr.title)}</b>${
        tr.subtitle ? `<i>${esc(tr.subtitle)}</i>` : ""
      }</span><span class="d">${esc(clockText(tr.lengthMs))}</span></div>`;
      return `<li>${head}<audio controls preload="none" src="./${t}/audio/${i}">Your browser cannot play this song.</audio><p class="ld" role="status">Getting the audio ready…</p></li>`;
    })
    .join("\n");
  return `${head(v.title, `${og.join("\n")}\n`)}<body>
<main class="pl">
<img class="cover" src="./${t}/cover" alt="" width="260" height="260">
<p class="kind">Playlist</p>
<h1>${esc(v.title)}</h1>
<p class="len">${esc(count)} · ${esc(totalText(v.totalMs))}</p>
<ol>
${rows}
</ol>
<p class="foot">Shared with SoundBucket</p>
</main>
<script>${PLAYLIST_SCRIPT}</script>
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
