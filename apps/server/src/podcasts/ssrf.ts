/**
 * Pure outbound-URL policy for podcast code (phase 4 spec 4a.4): which URLs may be fetched, which
 * resolved addresses are acceptable, and the operator allow-list. No I/O here, so every rule is
 * unit-testable. `safe-fetch.ts` applies it on every hop, after DNS resolution, and pins the
 * validated address.
 */
export const MAX_URL_LENGTH = 2048;
export const ALLOWED_PORTS: ReadonlySet<number> = new Set([80, 443]);

/** The only identification sent to publishers and Apple: no contact, no instance URL, no user. */
export const userAgentFor = (version: string): string => `SoundBucket/${version}`;

// ---------------------------------------------------------------------------------------------
// IP parsing and classification
// ---------------------------------------------------------------------------------------------

/** Four bytes for a dotted-quad IPv4, else null. */
export function parseIPv4(s: string): number[] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
  if (!m) return null;
  const out = [m[1], m[2], m[3], m[4]].map((p) => Number(p));
  return out.every((n) => n >= 0 && n <= 255) ? out : null;
}

/** Sixteen bytes for an IPv6 literal (no brackets, no zone id), else null. */
export function parseIPv6(input: string): number[] | null {
  if (input.includes("%") || input.includes("[") || input.includes("]")) return null;
  let s = input;
  let tail: number[] = [];
  const lastColon = s.lastIndexOf(":");
  if (lastColon === -1) return null;
  const last = s.slice(lastColon + 1);
  if (last.includes(".")) {
    const v4 = parseIPv4(last);
    if (!v4) return null;
    tail = v4;
    s = `${s.slice(0, lastColon + 1)}0:0`; // placeholder groups, replaced below
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const groups = (part: string): number[] | null => {
    if (part === "") return [];
    const out: number[] = [];
    for (const g of part.split(":")) {
      if (!/^[0-9a-fA-F]{1,4}$/.test(g)) return null;
      out.push(Number.parseInt(g, 16));
    }
    return out;
  };
  const head = groups(halves[0] ?? "");
  if (!head) return null;
  let all: number[];
  if (halves.length === 2) {
    const rest = groups(halves[1] ?? "");
    if (!rest) return null;
    const fill = 8 - head.length - rest.length;
    if (fill < 1) return null;
    all = [...head, ...new Array<number>(fill).fill(0), ...rest];
  } else {
    all = head;
  }
  if (all.length !== 8) return null;
  const bytes: number[] = [];
  for (const g of all) bytes.push(g >> 8, g & 0xff);
  if (tail.length === 4) {
    bytes[12] = tail[0] as number;
    bytes[13] = tail[1] as number;
    bytes[14] = tail[2] as number;
    bytes[15] = tail[3] as number;
  }
  return bytes;
}

export interface ParsedIp {
  family: 4 | 6;
  bytes: number[];
}

export function parseIp(addr: string): ParsedIp | null {
  const v4 = parseIPv4(addr);
  if (v4) return { family: 4, bytes: v4 };
  const v6 = parseIPv6(addr);
  return v6 ? { family: 6, bytes: v6 } : null;
}

/** Does `bytes` fall into `net/bits` (same length byte arrays)? */
function inRange(bytes: number[], net: number[], bits: number): boolean {
  if (bytes.length !== net.length) return false;
  let remaining = bits;
  for (let i = 0; i < bytes.length && remaining > 0; i++) {
    const take = Math.min(8, remaining);
    const mask = (0xff << (8 - take)) & 0xff;
    if (((bytes[i] as number) & mask) !== ((net[i] as number) & mask)) return false;
    remaining -= take;
  }
  return true;
}

const v4 = (s: string): number[] => parseIPv4(s) as number[];
const v6 = (s: string): number[] => parseIPv6(s) as number[];

const BLOCKED_V4: readonly [number[], number][] = [
  [v4("0.0.0.0"), 8],
  [v4("10.0.0.0"), 8],
  [v4("100.64.0.0"), 10], // CGNAT: includes Tailscale and Alibaba metadata 100.100.100.200
  [v4("127.0.0.0"), 8],
  [v4("169.254.0.0"), 16], // link-local, cloud metadata 169.254.169.254
  [v4("172.16.0.0"), 12],
  [v4("192.0.0.0"), 24], // includes 192.0.0.192
  [v4("192.0.2.0"), 24],
  [v4("192.88.99.0"), 24],
  [v4("192.168.0.0"), 16],
  [v4("198.18.0.0"), 15],
  [v4("198.51.100.0"), 24],
  [v4("203.0.113.0"), 24],
  [v4("224.0.0.0"), 4],
  [v4("240.0.0.0"), 4], // includes 255.255.255.255
];

const BLOCKED_V6: readonly [number[], number][] = [
  [v6("::"), 128],
  [v6("::1"), 128],
  [v6("fc00::"), 7], // unique local, includes fd00:ec2::254
  [v6("fe80::"), 10],
  [v6("fec0::"), 10], // deprecated site-local
  [v6("ff00::"), 8],
  [v6("2001:db8::"), 32],
  [v6("100::"), 64],
  [v6("64:ff9b:1::"), 48], // local-use NAT64
  [v6("2001::"), 32], // Teredo: embeds an obfuscated IPv4 address
  [v6("::ffff:0:0:0"), 96], // SIIT (RFC 2765), not the v4-mapped ::ffff:0:0/96
];

function blockedV4(b: number[]): boolean {
  return BLOCKED_V4.some(([net, bits]) => inRange(b, net, bits));
}

/**
 * True when an address must not be connected to. Fails closed: anything that does not parse is
 * blocked. IPv6 transition forms are judged by the embedded IPv4 address.
 */
export function isBlockedAddress(addr: string): boolean {
  const ip = parseIp(addr);
  if (!ip) return true;
  if (ip.family === 4) return blockedV4(ip.bytes);
  const b = ip.bytes;
  if (BLOCKED_V6.some(([net, bits]) => inRange(b, net, bits))) return true;
  const tailV4 = b.slice(12, 16);
  // v4-mapped ::ffff:0:0/96
  if (inRange(b, v6("::ffff:0:0"), 96)) return blockedV4(tailV4);
  // NAT64 64:ff9b::/96
  if (inRange(b, v6("64:ff9b::"), 96)) return blockedV4(tailV4);
  // 6to4 2002::/16, embedded v4 in bytes 2..5
  if (inRange(b, v6("2002::"), 16)) return blockedV4(b.slice(2, 6));
  // v4-compatible ::/96 (deprecated)
  if (inRange(b, v6("::"), 96)) return blockedV4(tailV4);
  return false;
}

/** Every resolved address must pass; a mixed answer is an attack signature. */
export function anyBlocked(
  addrs: readonly string[],
  isAllowed: (a: string) => boolean = () => false,
): boolean {
  return addrs.some((a) => isBlockedAddress(a) && !isAllowed(a));
}

// ---------------------------------------------------------------------------------------------
// Allow-list (SB_PODCAST_ALLOW_HOSTS): env only, never settable through the API
// ---------------------------------------------------------------------------------------------

type AllowEntry =
  | { kind: "name"; host: string; port?: number | "any"; raw: string }
  | { kind: "ip"; bytes: number[]; port?: number | "any"; raw: string }
  | { kind: "cidr"; bytes: number[]; bits: number; port?: number | "any"; raw: string };

export interface AllowList {
  readonly empty: boolean;
  readonly entries: readonly string[];
  /**
   * The URL host (and port) is named by an entry: it is exempt from name, port and address rules.
   * A name entry matches only that name. An IP or CIDR entry matches only a URL whose host is itself
   * an IP literal inside it, and, without an explicit `:port`, only on ports 80 and 443.
   */
  hostAllowed(host: string, port: number): boolean;
}

export const EMPTY_ALLOW_LIST: AllowList = {
  empty: true,
  entries: [],
  hostAllowed: () => false,
};

/** A port number, or `*` for an explicit "any port". */
function parsePort(s: string): number | "any" | null {
  if (s === "*") return "any";
  if (!/^\d{1,5}$/.test(s)) return null;
  const n = Number(s);
  return n >= 1 && n <= 65535 ? n : null;
}

const HOSTNAME = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/;

function parseEntry(raw: string): AllowEntry | null {
  const e = raw.trim().toLowerCase();
  if (!e) return null;
  // CIDR
  const slash = e.indexOf("/");
  if (slash !== -1) {
    const addr = e.slice(0, slash).replace(/^\[|\]$/g, "");
    const bitsStr = e.slice(slash + 1);
    const ip = parseIp(addr);
    if (!ip || !/^\d{1,3}$/.test(bitsStr)) return null;
    const bits = Number(bitsStr);
    if (bits > (ip.family === 4 ? 32 : 128)) return null;
    return { kind: "cidr", bytes: ip.bytes, bits, raw: e };
  }
  // [v6]:port or [v6]
  if (e.startsWith("[")) {
    const close = e.indexOf("]");
    if (close === -1) return null;
    const ip = parseIPv6(e.slice(1, close));
    if (!ip) return null;
    const rest = e.slice(close + 1);
    if (rest === "") return { kind: "ip", bytes: ip, raw: e };
    if (!rest.startsWith(":")) return null;
    const port = parsePort(rest.slice(1));
    return port === null ? null : { kind: "ip", bytes: ip, port, raw: e };
  }
  // bare IPv6
  if ((e.match(/:/g) ?? []).length > 1) {
    const ip = parseIPv6(e);
    return ip ? { kind: "ip", bytes: ip, raw: e } : null;
  }
  let host = e;
  let port: number | "any" | undefined;
  const colon = e.indexOf(":");
  if (colon !== -1) {
    host = e.slice(0, colon);
    const p = parsePort(e.slice(colon + 1));
    if (p === null) return null;
    port = p;
  }
  host = host.replace(/\.$/, "");
  const ip4 = parseIPv4(host);
  if (ip4) return { kind: "ip", bytes: ip4, port, raw: e };
  // Looks like a dotted number that is not a valid IPv4: refuse rather than treat as a name.
  if (/^[\d.]+$/.test(host) || !HOSTNAME.test(host)) return null;
  return { kind: "name", host, port, raw: e };
}

export interface AllowListParse {
  list: AllowList;
  /** Entries that did not parse; startup fails when any exist. */
  invalid: string[];
}

export function parseAllowList(raw: string | undefined): AllowListParse {
  const entries: AllowEntry[] = [];
  const invalid: string[] = [];
  for (const part of (raw ?? "").split(",")) {
    if (!part.trim()) continue;
    const e = parseEntry(part);
    if (e) entries.push(e);
    else invalid.push(part.trim());
  }
  if (entries.length === 0) return { list: EMPTY_ALLOW_LIST, invalid };
  const matchesIp = (e: AllowEntry, bytes: number[]) =>
    e.kind === "ip"
      ? e.bytes.length === bytes.length && e.bytes.every((x, i) => x === bytes[i])
      : e.kind === "cidr"
        ? inRange(bytes, e.bytes, e.bits)
        : false;
  const list: AllowList = {
    empty: false,
    entries: entries.map((e) => e.raw),
    hostAllowed(host, port) {
      const ip = parseIp(host);
      for (const e of entries) {
        if (e.port !== undefined && e.port !== "any" && e.port !== port) continue;
        // An address entry without a port is not "every port": only the web ports.
        if (e.kind !== "name" && e.port === undefined && !ALLOWED_PORTS.has(port)) continue;
        if (e.kind === "name") {
          if (!ip && e.host === host) return true;
        } else if (ip && matchesIp(e, ip.bytes)) return true;
      }
      return false;
    },
  };
  return { list, invalid };
}

// ---------------------------------------------------------------------------------------------
// URL policy
// ---------------------------------------------------------------------------------------------

const BLOCKED_SUFFIXES = [
  ".localhost",
  ".local",
  ".internal",
  ".localdomain",
  ".home.arpa",
] as const;

export function isBlockedHostName(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/\.+$/, "");
  if (h === "localhost" || h === "local" || h === "internal" || h === "localdomain") return true;
  if (h === "home.arpa") return true;
  return BLOCKED_SUFFIXES.some((s) => h.endsWith(s));
}

export type UrlRejection =
  | { ok: false; kind: "invalid"; reason: "syntax" | "scheme" | "userinfo" | "length" | "host" }
  | { ok: false; kind: "blocked"; stage: "url" | "port" };

export interface CheckedUrl {
  ok: true;
  url: URL;
  /** Lower-case host without brackets or trailing dot. */
  host: string;
  port: number;
  ipLiteral: boolean;
  /** Named by the allow-list: the address and port rules do not apply to this host. */
  allowListed: boolean;
}

export type UrlCheck = CheckedUrl | UrlRejection;

/** Scheme, userinfo, length and host presence only (no port or address rules). */
export function checkUrlSyntax(raw: string, base?: string): UrlRejection | { ok: true; url: URL } {
  if (raw.length > MAX_URL_LENGTH) return { ok: false, kind: "invalid", reason: "length" };
  let url: URL;
  try {
    url = base ? new URL(raw, base) : new URL(raw);
  } catch {
    return { ok: false, kind: "invalid", reason: "syntax" };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { ok: false, kind: "invalid", reason: "scheme" };
  }
  if (url.username !== "" || url.password !== "") {
    return { ok: false, kind: "invalid", reason: "userinfo" };
  }
  if (url.hostname === "") return { ok: false, kind: "invalid", reason: "host" };
  url.hash = "";
  if (url.href.length > MAX_URL_LENGTH) return { ok: false, kind: "invalid", reason: "length" };
  return { ok: true, url };
}

export function hostOfUrl(url: URL): string {
  return url.hostname
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "")
    .toLowerCase();
}

/**
 * The full URL policy, applied to the first URL and to every redirect target (`base` resolves a
 * relative `Location`). Judges the WHATWG-normalised host, so decimal, octal, hex and short IPv4
 * forms are seen as the address they really are. Address checks after DNS are separate.
 */
export function checkUrl(raw: string, opts: { allow?: AllowList; base?: string } = {}): UrlCheck {
  const allow = opts.allow ?? EMPTY_ALLOW_LIST;
  const syn = checkUrlSyntax(raw, opts.base);
  if (!syn.ok) return syn;
  const url = syn.url;
  const host = hostOfUrl(url);
  const port = url.port !== "" ? Number(url.port) : url.protocol === "https:" ? 443 : 80;
  const ip = parseIp(host);
  const allowListed = allow.hostAllowed(host, port);
  const base: Omit<CheckedUrl, "allowListed"> = {
    ok: true,
    url,
    host,
    port,
    ipLiteral: ip !== null,
  };
  if (allowListed) return { ...base, allowListed: true };
  if (!ALLOWED_PORTS.has(port)) return { ok: false, kind: "blocked", stage: "port" };
  if (!ip && isBlockedHostName(host)) return { ok: false, kind: "blocked", stage: "url" };
  if (ip && isBlockedAddress(host)) {
    return { ok: false, kind: "blocked", stage: "url" };
  }
  return { ...base, allowListed: false };
}

// ---------------------------------------------------------------------------------------------
// Redaction
// ---------------------------------------------------------------------------------------------

/**
 * Replace every URL in `text` by `scheme://host` (path, query and userinfo are secrets for private
 * feeds). Anything that looks like a URL but does not parse becomes `[url]`.
 */
export function redactUrlText(text: string): string {
  return text.replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>)]+/gi, (m) => {
    try {
      const u = new URL(m);
      return `${u.protocol}//${u.hostname}`;
    } catch {
      return "[url]";
    }
  });
}

/** Host of a URL string for logs and audit details, or `invalid` when it does not parse. */
export function hostForLog(raw: string): string {
  try {
    return new URL(raw).hostname;
  } catch {
    return "invalid";
  }
}
