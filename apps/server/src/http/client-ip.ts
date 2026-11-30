import { BlockList, isIP } from "node:net";
import type { FastifyRequest } from "fastify";

// The names proxy-addr (Fastify trustProxy) understands, expanded to CIDRs.
const NAMED_RANGES: Record<string, string[]> = {
  loopback: ["127.0.0.0/8", "::1/128"],
  linklocal: ["169.254.0.0/16", "fe80::/10"],
  uniquelocal: ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "fc00::/7"],
};

/** Strip the IPv4-mapped IPv6 prefix so `::ffff:10.0.0.1` matches an IPv4 range. */
const normalise = (addr: string) => addr.replace(/^::ffff:/i, "");

function addEntry(list: BlockList, entry: string): void {
  const named = NAMED_RANGES[entry];
  if (named) {
    for (const n of named) addEntry(list, n);
    return;
  }
  const [addr = "", bits] = entry.split("/");
  const type = isIP(addr) === 6 ? "ipv6" : "ipv4";
  if (bits === undefined) list.addAddress(addr, type);
  else list.addSubnet(addr, Number(bits), type);
}

/** Predicate: is this peer address one of the trusted proxies (same syntax as SB_TRUSTED_PROXIES)? */
export function trustedPeerMatcher(trustedProxies: readonly string[]): (peer: string) => boolean {
  const list = new BlockList();
  for (const entry of trustedProxies) addEntry(list, entry);
  return (peer) => {
    const addr = normalise(peer);
    const family = isIP(addr);
    return family !== 0 && list.check(addr, family === 6 ? "ipv6" : "ipv4");
  };
}

export type ClientIpResolver = (request: FastifyRequest) => string;

/**
 * The platform rule for `X-Forwarded-For` behind Cloudflare -> Traefik: Traefik rewrites the
 * header, so it holds either `<peer>` (one entry) or `<..., client, cloudflare-edge>` (two or
 * more). Two or more: the second-to-last entry. One: that entry. Entries are trimmed and empty
 * ones ignored. Returns undefined when nothing usable is left or the choice is not a valid IP.
 */
export function clientFromForwardedFor(raw: string | string[] | undefined): string | undefined {
  const joined = Array.isArray(raw) ? raw.join(",") : raw;
  if (!joined) return undefined;
  const entries = joined
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  const chosen = entries.length >= 2 ? entries[entries.length - 2] : entries[0];
  return chosen && isIP(chosen) ? chosen : undefined;
}

/**
 * Client IP = the value of `header` when the direct TCP peer is a trusted proxy and the value is
 * a valid IP; otherwise Fastify's `request.ip`. The header is never honoured from other peers,
 * so a client cannot spoof it by sending it directly. For `x-forwarded-for` the entry is picked
 * by `clientFromForwardedFor`, and an unusable header falls back to the peer address.
 */
export function createClientIpResolver(opts: {
  header?: string;
  trustedProxies?: readonly string[];
}): ClientIpResolver {
  const header = opts.header?.toLowerCase();
  const trusted = trustedPeerMatcher(opts.trustedProxies ?? []);
  return (request) => {
    if (header) {
      const peer = request.socket.remoteAddress;
      if (peer && trusted(peer)) {
        if (header === "x-forwarded-for") {
          return clientFromForwardedFor(request.headers[header]) ?? peer;
        }
        const raw = request.headers[header];
        const value = (Array.isArray(raw) ? raw[0] : raw)?.trim();
        if (value && isIP(value)) return value;
      }
    }
    return request.ip;
  };
}

declare module "fastify" {
  interface FastifyInstance {
    resolveClientIp: ClientIpResolver;
  }
}

/** The client's IP for this request (use for login rate limiting and logs). */
export function clientIp(request: FastifyRequest): string {
  return request.server.resolveClientIp(request);
}
