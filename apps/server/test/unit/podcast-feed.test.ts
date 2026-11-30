import { describe, expect, it } from "vitest";
import {
  classifyEnclosure,
  cleanEnclosureType,
  decodeEntities,
  FeedParseError,
  htmlToText,
  parseDate,
  parseDuration,
  parseFeed,
} from "../../src/podcasts/feed.js";

const NOW = Date.UTC(2026, 10, 9, 12, 0, 0);
const opts = { maxBytes: 5 * 1024 * 1024, maxEpisodes: 5000, now: NOW };

const wrap = (channel: string, ns = "") =>
  `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd" xmlns:content="http://purl.org/rss/1.0/modules/content/" xmlns:atom="http://www.w3.org/2005/Atom" xmlns:podcast="https://podcastindex.org/namespace/1.0" ${ns}><channel>${channel}</channel></rss>`;

const item = (inner: string) => `<item>${inner}</item>`;
const enc = (url: string, type = "audio/mpeg", len = "1234") =>
  `<enclosure url="${url}" type="${type}" length="${len}"/>`;

const parse = (xml: string) => parseFeed(xml, opts);
const fails = (xml: string, code: "not_a_feed" | "feed_too_large" = "not_a_feed") => {
  try {
    parseFeed(xml, opts);
  } catch (e) {
    expect(e).toBeInstanceOf(FeedParseError);
    expect((e as FeedParseError).code).toBe(code);
    return;
  }
  throw new Error("expected the feed to be rejected");
};

describe("parseFeed: a full RSS 2.0 feed with all namespaces", () => {
  const xml = wrap(`
    <title>The Show &amp; Friends</title>
    <link>https://example.com/show</link>
    <language>en-us</language>
    <ttl>120</ttl>
    <itunes:author>Jane Host</itunes:author>
    <itunes:explicit>yes</itunes:explicit>
    <itunes:image href="https://example.com/cover.jpg"/>
    <itunes:new-feed-url>https://evil.example.net/hijack.xml</itunes:new-feed-url>
    <atom:link href="https://example.com/feed.xml" rel="self" type="application/rss+xml"/>
    <description><![CDATA[<p>Hello <b>world</b>.</p><p>Second&nbsp;para &amp; more</p>]]></description>
    <podcast:locked>yes</podcast:locked>
    ${item(`
      <title>Episode 2: The &quot;sequel&quot;</title>
      <guid isPermaLink="false">  ep-2  </guid>
      <pubDate>Mon, 02 Nov 2026 10:00:00 +0000</pubDate>
      <itunes:duration>1:02:03</itunes:duration>
      <itunes:season>2</itunes:season><itunes:episode>5</itunes:episode>
      <itunes:episodeType>bonus</itunes:episodeType>
      <itunes:explicit>true</itunes:explicit>
      <content:encoded><![CDATA[<p>Rich <i>notes</i></p>]]></content:encoded>
      <description>plain fallback</description>
      ${enc("https://cdn.example.com/ep2.mp3?x=1")}`)}
    ${item(`<title>Episode 1</title><guid>ep-1</guid><pubDate>2026-10-01T08:30:00Z</pubDate>${enc("http://cdn.example.com/ep1.m4a", "audio/x-m4a")}`)}
  `);
  const f = parse(xml);

  it("reads the show", () => {
    expect(f.title).toBe("The Show & Friends");
    expect(f.author).toBe("Jane Host");
    expect(f.language).toBe("en-us");
    expect(f.siteUrl).toBe("https://example.com/show");
    expect(f.explicit).toBe(true);
    expect(f.coverUrl).toBe("https://example.com/cover.jpg");
    expect(f.ttlMinutes).toBe(120);
    expect(f.description).toBe("Hello world.\nSecond para & more");
  });

  it("ignores itunes:new-feed-url entirely", () => {
    expect(JSON.stringify(f)).not.toContain("hijack");
  });

  it("reads the episodes", () => {
    expect(f.episodes).toHaveLength(2);
    const [e2, e1] = f.episodes;
    expect(e2).toMatchObject({
      guid: "ep-2",
      title: 'Episode 2: The "sequel"',
      durationMs: 3_723_000,
      season: 2,
      number: 5,
      episodeType: "bonus",
      explicit: true,
      enclosureUrl: "https://cdn.example.com/ep2.mp3?x=1",
      enclosureType: "audio/mpeg",
      enclosureSize: 1234,
      mediaKind: "audio",
      description: "Rich notes",
      pubDate: Date.UTC(2026, 10, 2, 10),
    });
    expect(e1).toMatchObject({
      guid: "ep-1",
      pubDate: Date.UTC(2026, 9, 1, 8, 30),
      mediaKind: "audio",
    });
  });
});

describe("parseFeed: details", () => {
  it("uses itunes:author before managingEditor, and image/url when there is no itunes:image", () => {
    const f = parse(
      wrap(
        `<title>T</title><managingEditor>ed@example.com (Ed)</managingEditor><image><url>https://example.com/i.png</url></image>${item(`<guid>a</guid>${enc("https://c.example.com/a.mp3")}`)}`,
      ),
    );
    expect(f.author).toBe("ed@example.com (Ed)");
    expect(f.coverUrl).toBe("https://example.com/i.png");
  });

  it("falls back to Untitled, sha256 of the enclosure for a missing guid, and keeps the first duplicate", () => {
    const f = parse(
      wrap(
        `<title>T</title>${item(enc("https://c.example.com/a.mp3"))}${item(`<guid>dup</guid><title>first</title>${enc("https://c.example.com/b.mp3")}`)}${item(`<guid>dup</guid><title>second</title>${enc("https://c.example.com/c.mp3")}`)}`,
      ),
    );
    expect(f.episodes).toHaveLength(2);
    expect(f.episodes[0]?.title).toBe("Untitled");
    expect(f.episodes[0]?.guid).toMatch(/^[0-9a-f]{64}$/);
    expect(f.episodes[1]).toMatchObject({ guid: "dup", title: "first" });
  });

  it("caps a guid at 500 characters", () => {
    const f = parse(
      wrap(
        `<title>T</title>${item(`<guid>${"g".repeat(900)}</guid>${enc("https://c.example.com/a.mp3")}`)}`,
      ),
    );
    expect(f.episodes[0]?.guid).toHaveLength(500);
  });

  it("skips items without an enclosure and with invalid enclosure URLs", () => {
    const f = parse(
      wrap(
        `<title>T</title>${item("<guid>none</guid><title>no media</title>")}${item(`<guid>bad</guid>${enc("ftp://c.example.com/a.mp3")}`)}${item(`<guid>userinfo</guid>${enc("https://u:p@c.example.com/a.mp3")}`)}${item(`<guid>ok</guid>${enc("https://c.example.com/a.mp3")}`)}`,
      ),
    );
    expect(f.episodes.map((e) => e.guid)).toEqual(["ok"]);
    expect(f.itemCount).toBe(4);
  });

  it("clamps a far-future pubDate to one day ahead", () => {
    const f = parse(
      wrap(
        `<title>T</title>${item(`<guid>a</guid><pubDate>Fri, 01 Jan 2100 00:00:00 GMT</pubDate>${enc("https://c.example.com/a.mp3")}`)}`,
      ),
    );
    expect(f.episodes[0]?.pubDate).toBe(NOW + 86_400_000);
  });

  it("keeps only the newest episodes beyond the cap", () => {
    const items = Array.from({ length: 60 }, (_, i) =>
      item(
        `<guid>g${i}</guid><pubDate>${new Date(Date.UTC(2026, 0, 1 + i)).toUTCString()}</pubDate>${enc(`https://c.example.com/${i}.mp3`)}`,
      ),
    ).join("");
    const f = parseFeed(wrap(`<title>T</title>${items}`), { ...opts, maxEpisodes: 50 });
    expect(f.episodes).toHaveLength(50);
    expect(f.episodes.some((e) => e.guid === "g59")).toBe(true);
    expect(f.episodes.some((e) => e.guid === "g0")).toBe(false);
    expect(f.warnings).toContain("feed truncated to the newest episodes");
  });

  it("strips HTML and caps long descriptions at 4000 characters", () => {
    const long = `<p>${"word ".repeat(2000)}</p>`;
    const f = parse(
      wrap(
        `<title>T</title><description>${long.replace(/</g, "&lt;")}</description>${item(`<guid>a</guid><description><![CDATA[${long}]]></description>${enc("https://c.example.com/a.mp3")}`)}`,
      ),
    );
    expect(f.description?.length).toBeLessThanOrEqual(4000);
    expect(f.description).not.toContain("<");
    expect(f.episodes[0]?.description?.length).toBeLessThanOrEqual(4000);
  });

  it("strips NUL and control characters", () => {
    const f = parse(
      wrap(
        `<title>Ti&#0;tle&#x7;X</title>${item(`<guid>a</guid><title>A&#1;B</title>${enc("https://c.example.com/a.mp3")}`)}`,
      ),
    );
    expect(f.title).toBe("TitleX");
    expect(f.episodes[0]?.title).toBe("AB");
  });
});

describe("durations and dates", () => {
  it("parses N, MM:SS and H:MM:SS and rejects nonsense", () => {
    expect(parseDuration("90")).toBe(90_000);
    expect(parseDuration("12:34")).toBe(754_000);
    expect(parseDuration("1:02:03")).toBe(3_723_000);
    expect(parseDuration("00:00:45.5")).toBe(45_500);
    for (const bad of ["", "abc", "1:2:3:4", "-5", "0", "12:xx", "99999999"]) {
      expect(parseDuration(bad), bad).toBeNull();
    }
    expect(parseDuration(null)).toBeNull();
  });
  it("parses RFC 822 and ISO 8601 and rejects garbage", () => {
    expect(parseDate("Tue, 03 Nov 2026 10:00:00 GMT", NOW)).toBe(Date.UTC(2026, 10, 3, 10));
    expect(parseDate("Tue, 03 Nov 2026 10:00:00 -0500", NOW)).toBe(Date.UTC(2026, 10, 3, 15));
    expect(parseDate("2026-11-03T10:00:00Z", NOW)).toBe(Date.UTC(2026, 10, 3, 10));
    expect(parseDate("2026-11-03", NOW)).toBe(Date.UTC(2026, 10, 3));
    expect(parseDate("yesterday-ish", NOW)).toBeNull();
    expect(parseDate(null, NOW)).toBeNull();
  });
});

describe("enclosure classification", () => {
  const c = (type: string | null, url: string) => classifyEnclosure(type, new URL(url));
  it("audio by type or extension", () => {
    expect(c("audio/mpeg", "https://x.test/a")).toBe("audio");
    expect(c("audio/x-m4a", "https://x.test/a")).toBe("audio");
    for (const ext of ["mp3", "m4a", "aac", "ogg", "oga", "opus", "flac", "wav"]) {
      expect(c(null, `https://x.test/a.${ext}`), ext).toBe("audio");
      expect(c("application/octet-stream", `https://x.test/a.${ext}`), ext).toBe("audio");
    }
  });
  it("video by type, or by .mp4/.m4v with no useful type", () => {
    for (const t of ["video/mp4", "video/x-m4v", "video/m4v"])
      expect(c(t, "https://x.test/v")).toBe("video");
    expect(c(null, "https://x.test/v.mp4")).toBe("video");
    expect(c("application/octet-stream", "https://x.test/v.m4v")).toBe("video");
  });
  it("HLS and anything else is skipped", () => {
    expect(c("application/vnd.apple.mpegurl", "https://x.test/live")).toBe("hls");
    expect(c("application/x-mpegURL", "https://x.test/live")).toBe("hls");
    expect(c("audio/mpeg", "https://x.test/stream.m3u8")).toBe("hls");
    expect(c("application/pdf", "https://x.test/a.pdf")).toBe("unsupported");
    expect(c("video/webm", "https://x.test/a.webm")).toBe("unsupported");
  });
  it("counts HLS and unknown items as unsupported with a single kept warning", () => {
    const f = parse(
      wrap(
        `<title>T</title>${item(`<guid>h</guid>${enc("https://c.example.com/live.m3u8", "application/x-mpegURL")}`)}${item(`<guid>p</guid>${enc("https://c.example.com/a.pdf", "application/pdf")}`)}${item(`<guid>v</guid>${enc("https://c.example.com/v.mp4", "video/mp4")}`)}`,
      ),
    );
    expect(f.unsupported).toBe(2);
    expect(f.warnings).toEqual(["unsupported enclosure type"]);
    expect(f.episodes).toHaveLength(1);
    expect(f.episodes[0]?.mediaKind).toBe("video");
  });
});

describe("hostile input", () => {
  it("rejects DOCTYPE and ENTITY declarations (XXE, billion laughs)", () => {
    fails(
      `<?xml version="1.0"?><!DOCTYPE rss [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><rss><channel><title>&xxe;</title></channel></rss>`,
    );
    fails(`<!doctype rss><rss version="2.0"><channel><title>x</title></channel></rss>`);
    const laughs = `<?xml version="1.0"?><!DOCTYPE lolz [<!ENTITY lol "lol"><!ENTITY lol2 "&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;">]><rss version="2.0"><channel><title>&lol2;</title></channel></rss>`;
    fails(laughs);
    fails(`<rss version="2.0"><channel><title>x</title><!ENTITY a "b"></channel></rss>`);
  });

  it("never expands entities: references are decoded by hand and external ones stay text", () => {
    const f = parse(
      wrap(
        `<title>a &amp;xxe; &lt;b&gt; &#65;&#x42; &bogus;</title>${item(`<guid>a</guid>${enc("https://c.example.com/a.mp3")}`)}`,
      ),
    );
    expect(f.title).toBe("a &xxe; <b> AB &bogus;");
    expect(decodeEntities("&amp;amp;")).toBe("&amp;");
  });

  it("rejects deeply nested documents (linear scan, no stack blow-up)", () => {
    const depth = 60_000;
    fails(
      `<rss version="2.0"><channel><title>x</title>${"<a>".repeat(depth)}${"</a>".repeat(depth)}</channel></rss>`,
    );
    const ok = 20;
    parse(
      wrap(
        `<title>x</title>${"<a>".repeat(ok)}${"</a>".repeat(ok)}${item(`<guid>a</guid>${enc("https://c.example.com/a.mp3")}`)}`,
      ),
    );
    fails(
      `<rss version="2.0"><channel><title>x</title>${"<a>".repeat(101)}${"</a>".repeat(101)}</channel></rss>`,
    );
  });

  it("is not fooled by a '>' inside an attribute when counting depth", () => {
    const sneaky = `<a x=">">`.repeat(150);
    fails(`<rss version="2.0"><channel><title>x</title>${sneaky}</channel></rss>`);
  });

  it("survives a huge element count within the size cap", () => {
    const many = "<i/>".repeat(100_000);
    const f = parse(
      wrap(`<title>x</title>${many}${item(`<guid>a</guid>${enc("https://c.example.com/a.mp3")}`)}`),
    );
    expect(f.episodes).toHaveLength(1);
    fails(wrap(`<title>x</title>${"<i/>".repeat(450_000)}`));
  });

  it("enforces the size cap on bytes", () => {
    expect(() => parseFeed(wrap("<title>x</title>"), { ...opts, maxBytes: 100 })).toThrow(
      FeedParseError,
    );
    try {
      parseFeed(wrap("<title>x</title>"), { ...opts, maxBytes: 100 });
    } catch (e) {
      expect((e as FeedParseError).code).toBe("feed_too_large");
    }
  });

  it("rejects Atom, JSON Feed, HTML and junk", () => {
    fails(
      `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><title>x</title><entry><title>e</title></entry></feed>`,
    );
    fails(`{"version":"https://jsonfeed.org/version/1.1","title":"x","items":[]}`);
    fails(`<html><head><title>Not a feed</title></head><body>hi</body></html>`);
    fails("");
    fails("just some text");
    fails(
      `<rss version="2.0"><channel><item><title>no channel title</title></item></channel></rss>`,
    );
    fails(`<rss version="2.0"><channel><title>unterminated`);
  });

  it("handles prototype-pollution style tags without polluting anything", () => {
    // The parser refuses these names outright; the feed is rejected, nothing is polluted.
    fails(wrap(`<title>x</title><constructor>z</constructor>`));
    fails(wrap(`<title>x</title><__proto__><polluted>y</polluted></__proto__>`));
    expect(({} as { polluted?: string }).polluted).toBeUndefined();
  });
});

describe("htmlToText", () => {
  it("converts structure to text and drops scripts", () => {
    expect(
      htmlToText(
        "<p>One</p><p>Two<br/>three</p><script>alert(1)</script><ul><li>a</li><li>b</li></ul>",
      ),
    ).toBe("One\nTwo\nthree\n• a\n• b");
  });

  it("keeps a lone '<' and an unclosed script as text, strips attributes and comments", () => {
    expect(htmlToText("x <b class='x'>bold</b> <!-- c --> 1 < 2")).toBe("x bold 1 < 2");
    expect(htmlToText("x <script>never closed")).toBe("x never closed");
    expect(htmlToText("<STYLE>p{}</STYLE>ok<SCRIPT >1</SCRIPT >!")).toBe("ok!");
  });

  // Finding 1: the old regexes were quadratic on "<a<a<a...". Linear now, and capped first.
  it("is linear on 1 MB of '<a' (no '>')", () => {
    const evil = "<a".repeat(512 * 1024);
    const t0 = performance.now();
    const out = htmlToText(evil);
    expect(performance.now() - t0).toBeLessThan(100);
    expect(out.length).toBeLessThanOrEqual(4000);
  });
  it("is linear on 1 MB of '<script>' and of '<script><a' with no closing tag", () => {
    for (const unit of ["<script>", "<script><a", "<style>x</style", "</p><li>"]) {
      const evil = unit.repeat(Math.ceil((1024 * 1024) / unit.length));
      const t0 = performance.now();
      htmlToText(evil);
      expect(performance.now() - t0, unit).toBeLessThan(100);
    }
  });
  it("is linear on 1 MB of '<a>' text and of '&amp;'", () => {
    for (const unit of ["<a>x", "&amp;", "<a <a >", "<<<<<<<<"]) {
      const evil = unit.repeat(Math.ceil((1024 * 1024) / unit.length));
      const t0 = performance.now();
      htmlToText(evil);
      expect(performance.now() - t0, unit).toBeLessThan(100);
    }
  });
  it("caps the input before scanning: text past 8x the cap never shows up", () => {
    const out = htmlToText(`${"<b></b>".repeat(10)}${"x".repeat(100)}`, 10);
    expect(out).toBe("x".repeat(10));
    expect(htmlToText(`${"y".repeat(500)}<script>alert(1)</script>`, 10)).toBe("y".repeat(10));
  });
  it("parses a feed whose description is 1 MB of '<a' quickly", () => {
    const evil = "&lt;a".repeat(200_000);
    const xml = wrap(
      `<title>t</title>${item(
        `<title>e</title><guid>g1</guid><description><![CDATA[${"<a".repeat(300_000)}]]></description>${enc("https://x.test/a.mp3")}`,
      )}${item(
        `<title>f</title><guid>g2</guid><content:encoded>${evil}</content:encoded>${enc("https://x.test/b.mp3")}`,
      )}`,
    );
    const t0 = performance.now();
    const feed = parse(xml);
    expect(performance.now() - t0).toBeLessThan(1000);
    expect(feed.episodes).toHaveLength(2);
  });
});

describe("enclosure type (finding 11)", () => {
  it("keeps only a bare type/subtype token", () => {
    expect(cleanEnclosureType("audio/mpeg")).toBe("audio/mpeg");
    expect(cleanEnclosureType("Audio/MPEG; charset=x")).toBe("audio/mpeg");
    expect(cleanEnclosureType("audio/mpeg\r\nX-Evil: 1")).toBeNull();
    expect(cleanEnclosureType("audio/mp\u0000eg")).toBeNull();
    expect(cleanEnclosureType("audio")).toBeNull();
    expect(cleanEnclosureType("")).toBeNull();
    expect(cleanEnclosureType(null)).toBeNull();
  });
  it("stores no CR/LF type from a feed", () => {
    const xml = wrap(
      `<title>t</title>${item(`<title>e</title><guid>g</guid>${enc("https://x.test/a.mp3", "audio/mpeg&#13;&#10;X-Evil: 1")}`)}`,
    );
    const feed = parse(xml);
    expect(feed.episodes[0]?.enclosureType).toBeNull();
    expect(feed.episodes[0]?.mediaKind).toBe("audio"); // the .mp3 path still classifies it
  });
});
