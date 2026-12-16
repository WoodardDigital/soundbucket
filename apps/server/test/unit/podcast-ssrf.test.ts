import { describe, expect, it } from "vitest";
import {
  anyBlocked,
  checkUrl,
  checkUrlSyntax,
  hostForLog,
  isBlockedAddress,
  isBlockedHostName,
  parseAllowList,
  parseIp,
  redactUrlText,
} from "../../src/podcasts/ssrf.js";

/** [first, last, one before, one after] of each blocked range. */
const V4_RANGES: [string, string, string | null, string | null][] = [
  ["0.0.0.0", "0.255.255.255", null, "1.0.0.0"],
  ["10.0.0.0", "10.255.255.255", "9.255.255.255", "11.0.0.0"],
  ["100.64.0.0", "100.127.255.255", "100.63.255.255", "100.128.0.0"],
  ["127.0.0.0", "127.255.255.255", "126.255.255.255", "128.0.0.0"],
  ["169.254.0.0", "169.254.255.255", "169.253.255.255", "169.255.0.0"],
  ["172.16.0.0", "172.31.255.255", "172.15.255.255", "172.32.0.0"],
  ["192.0.0.0", "192.0.0.255", "191.255.255.255", "192.0.1.0"],
  ["192.0.2.0", "192.0.2.255", "192.0.1.255", "192.0.3.0"],
  ["192.88.99.0", "192.88.99.255", "192.88.98.255", "192.88.100.0"],
  ["192.168.0.0", "192.168.255.255", "192.167.255.255", "192.169.0.0"],
  ["198.18.0.0", "198.19.255.255", "198.17.255.255", "198.20.0.0"],
  ["198.51.100.0", "198.51.100.255", "198.51.99.255", "198.51.101.0"],
  ["203.0.113.0", "203.0.113.255", "203.0.112.255", "203.0.114.0"],
  ["224.0.0.0", "239.255.255.255", "223.255.255.255", null],
  ["240.0.0.0", "255.255.255.255", null, null],
];

describe("isBlockedAddress: IPv4", () => {
  for (const [first, last, before, after] of V4_RANGES) {
    it(`blocks ${first} - ${last} and allows its neighbours`, () => {
      expect(isBlockedAddress(first)).toBe(true);
      expect(isBlockedAddress(last)).toBe(true);
      if (before) expect(isBlockedAddress(before)).toBe(false);
      if (after) expect(isBlockedAddress(after)).toBe(false);
    });
  }
  it("blocks the metadata addresses and allows public ones", () => {
    for (const a of ["169.254.169.254", "100.100.100.200", "192.0.0.192"]) {
      expect(isBlockedAddress(a), a).toBe(true);
    }
    for (const a of ["8.8.8.8", "1.1.1.1", "93.184.216.34"])
      expect(isBlockedAddress(a)).toBe(false);
  });
  it("fails closed for anything that does not parse", () => {
    for (const a of ["", "not an ip", "1.2.3", "300.1.1.1", "1.2.3.4.5", "::g"]) {
      expect(isBlockedAddress(a), a).toBe(true);
    }
  });
});

describe("isBlockedAddress: IPv6", () => {
  const blocked = [
    "::",
    "::1",
    "fc00::",
    "fdff:ffff:ffff:ffff:ffff:ffff:ffff:ffff",
    "fd00:ec2::254",
    "fe80::",
    "febf:ffff:ffff:ffff:ffff:ffff:ffff:ffff",
    "ff00::",
    "ff02::1",
    "2001:db8::",
    "2001:db8:ffff:ffff:ffff:ffff:ffff:ffff",
    "100::",
    "100::ffff:ffff:ffff:ffff",
    "2001::", // Teredo 2001::/32
    "2001:0:4136:e378:8000:63bf:3fff:fdd2",
    "::ffff:0:0:0", // SIIT ::ffff:0:0:0/96
    "::ffff:0:8.8.8.8",
  ];
  const allowed = [
    "2001:1::1", // just outside Teredo
    "::ffff:1:0:0",
    "2001:4860:4860::8888",
    "2606:4700:4700::1111",
    "fbff::1",
    "2001:db7::1",
    "2001:db9::1",
    "100:0:0:1::1",
  ];
  for (const a of blocked) it(`blocks ${a}`, () => expect(isBlockedAddress(a)).toBe(true));
  for (const a of allowed.filter(Boolean))
    it(`allows ${a}`, () => expect(isBlockedAddress(a)).toBe(false));

  it("judges v4-mapped, NAT64, 6to4 and v4-compatible forms by the embedded IPv4", () => {
    for (const a of [
      "::ffff:127.0.0.1",
      "::ffff:7f00:1",
      "::ffff:10.1.2.3",
      "::ffff:169.254.169.254",
      "64:ff9b::7f00:1",
      "64:ff9b::192.168.1.1",
      "2002:7f00:1::",
      "2002:c0a8:101::1",
      "2002:a9fe:a9fe::",
      "::7f00:1",
      "::10.0.0.1",
    ]) {
      expect(isBlockedAddress(a), a).toBe(true);
    }
    for (const a of ["::ffff:8.8.8.8", "64:ff9b::808:808", "2002:808:808::1", "::808:808"]) {
      expect(isBlockedAddress(a), a).toBe(false);
    }
  });
  it("refuses zone ids", () => {
    expect(isBlockedAddress("fe80::1%eth0")).toBe(true);
    expect(isBlockedAddress("2001:4860:4860::8888%eth0")).toBe(true);
  });
  it("parses compressed and embedded forms", () => {
    expect(parseIp("::1")?.bytes[15]).toBe(1);
    expect(parseIp("1:2:3:4:5:6:1.2.3.4")?.bytes.slice(12)).toEqual([1, 2, 3, 4]);
    expect(parseIp("1::2::3")).toBeNull();
  });
});

describe("anyBlocked", () => {
  it("blocks the whole name when one answer is private", () => {
    expect(anyBlocked(["93.184.216.34", "10.0.0.5"])).toBe(true);
    expect(anyBlocked(["93.184.216.34", "2606:4700::1111"])).toBe(false);
  });
  it("takes no allow-list: an address entry never exempts a resolved name", () => {
    expect(anyBlocked(["10.1.1.1"])).toBe(true);
    expect(anyBlocked(["10.1.1.1"], (a) => a === "10.1.1.1")).toBe(false);
  });
});

describe("checkUrl", () => {
  const ok = (u: string) => checkUrl(u).ok;
  it("accepts public http and https URLs on the default ports, dropping the fragment", () => {
    const r = checkUrl("https://example.com/feed.xml?token=abc#frag");
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.url.hash).toBe("");
      expect(r.port).toBe(443);
      expect(r.host).toBe("example.com");
    }
    expect(ok("http://example.com:80/x")).toBe(true);
    expect(ok("https://example.com:443/x")).toBe(true);
  });
  it("refuses other schemes", () => {
    for (const u of [
      "file:///etc/passwd",
      "ftp://example.com/a",
      "gopher://example.com/",
      "data:text/plain,hi",
      "javascript:alert(1)",
      "blob:https://example.com/x",
    ]) {
      expect(ok(u), u).toBe(false);
    }
  });
  it("refuses userinfo, empty hosts, junk and long URLs", () => {
    expect(ok("https://user:pw@example.com/")).toBe(false);
    expect(ok("https://user@example.com/")).toBe(false);
    expect(ok("https://")).toBe(false);
    expect(ok("https://:443/")).toBe(false);
    expect(ok("not a url")).toBe(false);
    expect(ok(`https://example.com/${"a".repeat(2100)}`)).toBe(false);
  });
  it("classifies refusals: syntax is invalid, policy is blocked", () => {
    expect(checkUrl("file:///x")).toMatchObject({ ok: false, kind: "invalid" });
    expect(checkUrl("https://u:p@example.com/")).toMatchObject({ ok: false, kind: "invalid" });
    expect(checkUrl("http://localhost/")).toMatchObject({ ok: false, kind: "blocked" });
    expect(checkUrl("https://example.com:8443/")).toMatchObject({
      ok: false,
      kind: "blocked",
      stage: "port",
    });
  });
  it("refuses ports other than 80 and 443", () => {
    for (const p of [22, 25, 81, 3000, 8080, 8443, 9000, 6379]) {
      expect(ok(`http://example.com:${p}/`), String(p)).toBe(false);
    }
  });
  it("judges the normalised host: decimal, octal, hex and short IPv4", () => {
    for (const u of [
      "http://2130706433/",
      "http://0x7f.1/",
      "http://127.1/",
      "http://017700000001/",
      "http://0x7f000001/",
      "http://0177.0.0.1/",
      "http://169.254.169.254/latest/meta-data",
      "http://100.100.100.200/",
      "http://[::1]/",
      "http://[::ffff:127.0.0.1]/",
      "http://[::ffff:7f00:1]/",
      "http://[fd00:ec2::254]/",
      "http://[64:ff9b::7f00:1]/",
      "http://[2002:7f00:1::]/",
    ]) {
      expect(ok(u), u).toBe(false);
    }
    expect(ok("http://8.8.8.8/")).toBe(true);
    expect(ok("http://[2606:4700:4700::1111]/")).toBe(true);
  });
  it("refuses zone-id IPv6 hosts", () => {
    expect(ok("http://[fe80::1%25eth0]/")).toBe(false);
    expect(ok("http://[fe80::1%eth0]/")).toBe(false);
  });
  it("refuses local host names in any case, with a trailing dot, and subdomains", () => {
    for (const u of [
      "http://localhost/",
      "http://LOCALHOST./",
      "http://LocalHost/",
      "http://x.localhost/",
      "http://printer.local/",
      "http://svc.internal/",
      "http://nas.localdomain/",
      "http://router.home.arpa/",
      "http://x.localhost./",
    ]) {
      expect(ok(u), u).toBe(false);
    }
    expect(isBlockedHostName("example.com")).toBe(false);
    expect(isBlockedHostName("notlocalhost.com")).toBe(false);
  });
  it("checkUrlSyntax does not apply address or port rules", () => {
    expect(checkUrlSyntax("http://127.0.0.1:9000/a.mp3").ok).toBe(true);
    expect(checkUrlSyntax("ftp://x/a").ok).toBe(false);
  });
});

describe("allow-list", () => {
  it("parses hosts, host:port, IPs, bracketed IPv6 and CIDRs, and reports bad entries", () => {
    const r = parseAllowList(
      "feeds.lan, nas.lan:8080, 10.0.0.5, [fd00::1]:9000, 192.168.0.0/16, bad host!, 1.2.3.4/40",
    );
    expect(r.list.entries).toEqual([
      "feeds.lan",
      "nas.lan:8080",
      "10.0.0.5",
      "[fd00::1]:9000",
      "192.168.0.0/16",
    ]);
    expect(r.invalid).toEqual(["bad host!", "1.2.3.4/40"]);
  });
  it("an empty list changes nothing", () => {
    const r = parseAllowList(undefined);
    expect(r.list.empty).toBe(true);
    expect(checkUrl("http://127.0.0.1/", { allow: r.list }).ok).toBe(false);
  });
  it("a host entry exempts that host (any port) from name, port and address rules", () => {
    const { list } = parseAllowList("localhost");
    expect(checkUrl("http://localhost:9000/f.xml", { allow: list })).toMatchObject({
      ok: true,
      allowListed: true,
    });
    // other hosts stay refused
    expect(checkUrl("http://x.localhost/", { allow: list }).ok).toBe(false);
    expect(checkUrl("http://127.0.0.1/", { allow: list }).ok).toBe(false);
  });
  it("host:port only allows that port", () => {
    const { list } = parseAllowList("nas.lan:8080");
    expect(checkUrl("http://nas.lan:8080/", { allow: list }).ok).toBe(true);
    expect(checkUrl("http://nas.lan:8081/", { allow: list }).ok).toBe(false);
    expect(checkUrl("http://nas.lan/", { allow: list }).ok).toBe(true); // port 80 was never blocked
  });
  it("an IP or CIDR entry exempts IP-literal URLs inside it, nothing else", () => {
    const { list } = parseAllowList("10.1.0.0/16, 127.0.0.1");
    expect(checkUrl("http://10.1.2.3/", { allow: list }).ok).toBe(true);
    expect(checkUrl("https://10.1.2.3/", { allow: list }).ok).toBe(true);
    expect(checkUrl("http://127.0.0.1/", { allow: list }).ok).toBe(true);
    expect(checkUrl("http://10.2.0.1/", { allow: list }).ok).toBe(false);
    expect(checkUrl("http://192.168.1.1/", { allow: list }).ok).toBe(false);
    expect(checkUrl("http://169.254.169.254/", { allow: list }).ok).toBe(false);
    // a name that is not listed keeps its port rule even if it might resolve into the CIDR
    expect(checkUrl("http://other.example:3000/", { allow: list }).ok).toBe(false);
  });
  it("an IP or CIDR entry without a port allows only ports 80 and 443", () => {
    const { list } = parseAllowList("10.1.0.0/16, 127.0.0.1, 10.9.9.9:3000");
    expect(checkUrl("http://10.1.2.3:3000/", { allow: list }).ok).toBe(false);
    expect(checkUrl("http://127.0.0.1:9/", { allow: list }).ok).toBe(false);
    expect(list.hostAllowed("10.1.2.3", 8080)).toBe(false);
    // an explicit port still works, and only that port
    expect(checkUrl("http://10.9.9.9:3000/", { allow: list }).ok).toBe(true);
    expect(checkUrl("http://10.9.9.9:3001/", { allow: list }).ok).toBe(false);
    // `:*` is the explicit way to say every port
    const any = parseAllowList("127.0.0.1:*, [::1]:*").list;
    expect(checkUrl("http://127.0.0.1:9/", { allow: any }).ok).toBe(true);
    expect(checkUrl("http://[::1]:9/", { allow: any }).ok).toBe(true);
  });
});

describe("redaction", () => {
  it("keeps the host and drops path, query and userinfo", () => {
    expect(redactUrlText("failed https://feeds.example.com/p/secret?token=abc123 now")).toBe(
      "failed https://feeds.example.com now",
    );
    expect(redactUrlText("http://u:p@host.test/a?x=1")).toBe("http://host.test");
    expect(hostForLog("https://feeds.example.com/x?token=1")).toBe("feeds.example.com");
    expect(hostForLog("garbage")).toBe("invalid");
  });
});
