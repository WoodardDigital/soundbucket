/** Pure formatters and small helpers shared by screens and the player. */

/** 11h 35m, 42m, 45s. Rounds to the minute above one hour. */
export function formatDuration(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m`;
  return `${total}s`;
}

/** "6h 12m left". */
export function formatLeft(ms: number): string {
  return `${formatDuration(Math.max(0, ms))} left`;
}

/** Clock time: 7:42 or 1:02:03. */
export function formatClock(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const ss = String(s).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
}

/** Spoken form for aria-valuetext: "7 minutes 42 seconds". */
export function formatSpoken(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const parts: string[] = [];
  if (h) parts.push(`${h} ${h === 1 ? "hour" : "hours"}`);
  if (m) parts.push(`${m} ${m === 1 ? "minute" : "minutes"}`);
  if (s || parts.length === 0) parts.push(`${s} ${s === 1 ? "second" : "seconds"}`);
  return parts.join(" ");
}

export function formatPercent(positionMs: number, durationMs: number): number {
  if (durationMs <= 0) return 0;
  return Math.min(100, Math.max(0, Math.round((positionMs / durationMs) * 100)));
}

/** 1.1 GB, 340 MB, 12 KB. */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let v = bytes;
  let i = 0;
  while (v >= 1000 && i < units.length - 1) {
    v /= 1000;
    i++;
  }
  const digits = i >= 3 ? 1 : 0;
  return `${v.toFixed(digits)} ${units[i]}`;
}

/** "just now", "5 min ago", "3 h ago", "2 d ago", else a date. */
export function timeAgo(ts: number, now = Date.now()): string {
  const diff = Math.max(0, now - ts);
  const min = Math.floor(diff / 60_000);
  if (min < 1) return "just now";
  if (min < 60) return `${min} min ago`;
  const h = Math.floor(min / 60);
  if (h < 24) return `${h} h ago`;
  const d = Math.floor(h / 24);
  if (d < 30) return `${d} d ago`;
  return new Date(ts).toLocaleDateString();
}

export function greeting(date = new Date()): string {
  const h = date.getHours();
  if (h < 12) return "Good morning";
  if (h < 18) return "Good afternoon";
  return "Good evening";
}

/** Group a TOTP secret in fours: "JBSW Y3DP EHPK 3PXP". */
export function groupKey(secret: string): string {
  return secret
    .replace(/\s+/g, "")
    .replace(/(.{4})/g, "$1 ")
    .trim();
}

export type PasswordStrength = { score: 0 | 1 | 2 | 3 | 4; label: string };

/** Length-based advice only; the server enforces 12..256 and "not the username". */
export function passwordStrength(pw: string): PasswordStrength {
  const n = pw.length;
  if (n === 0) return { score: 0, label: "" };
  if (n < 12) return { score: 1, label: "Too short" };
  const classes = [/[a-z]/, /[A-Z]/, /\d/, /[^A-Za-z0-9]/].filter((r) => r.test(pw)).length;
  if (n >= 20 || (n >= 16 && classes >= 3)) return { score: 4, label: "Strong" };
  if (n >= 16 || classes >= 3) return { score: 3, label: "Good" };
  return { score: 2, label: "Okay" };
}

export function initialOf(name: string | null | undefined): string {
  const t = (name ?? "").trim();
  return t ? (t[0] as string).toUpperCase() : "?";
}

export function authorsLine(authors: { name: string }[]): string {
  return authors.map((a) => a.name).join(", ");
}

const PALETTE: [string, string][] = [
  ["#7A2E3A", "#F8E9D8"],
  ["#1F5E57", "#E3F4EF"],
  ["#203A5C", "#DCE7F5"],
  ["#5C4A1F", "#F7EDD2"],
  ["#1E2B4A", "#DDE6FA"],
  ["#8A3B12", "#FFE8D6"],
  ["#3A1418", "#F3DADC"],
  ["#3B3F8F", "#E7E8FF"],
  ["#2E5E3A", "#E4F5E8"],
  ["#5B3A75", "#F2E6FA"],
  ["#C2562B", "#FFF1E6"],
  ["#7A5A14", "#FFF4D9"],
];

/** Stable placeholder colours from a hash of the title. */
export function coverColors(title: string): { bg: string; fg: string } {
  let h = 5381;
  for (let i = 0; i < title.length; i++) h = ((h << 5) + h + title.charCodeAt(i)) | 0;
  const [bg, fg] = PALETTE[Math.abs(h) % PALETTE.length] as [string, string];
  return { bg, fg };
}

/** "1 song", "12 songs". */
export function songCount(n: number): string {
  return `${n} ${n === 1 ? "song" : "songs"}`;
}

/** "1 track", "9 tracks". */
export function trackCount(n: number): string {
  return `${n} ${n === 1 ? "track" : "tracks"}`;
}

/** "3 albums". */
export function albumCount(n: number): string {
  return `${n} ${n === 1 ? "album" : "albums"}`;
}

/** Track length for lists: 3:07, 1:02:03. */
export function formatTrackTime(ms: number): string {
  return formatClock(ms);
}

/** Album or playlist length: "47 min", "1 hr 12 min", "2 hr". Under a minute: "45 sec". */
export function formatAlbumLength(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  if (total < 60) return `${total} sec`;
  const mins = Math.round(total / 60);
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  if (h === 0) return `${m} min`;
  return m === 0 ? `${h} hr` : `${h} hr ${m} min`;
}

/** Album type word for the meta line; null means "Album". */
export function albumTypeWord(type: string | null | undefined): string {
  switch (type) {
    case "compilation":
      return "Compilation";
    case "single":
      return "Single";
    case "ep":
      return "EP";
    case "other":
      return "Release";
    default:
      return "Album";
  }
}

/** Artists of a track joined for display: "A, B". */
export function artistsLine(artists: { name: string }[]): string {
  return artists.map((a) => a.name).join(", ");
}
