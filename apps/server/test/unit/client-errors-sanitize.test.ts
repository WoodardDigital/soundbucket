import type { ClientErrorReport } from "@soundbucket/api";
import { describe, expect, it } from "vitest";
import { pathOnly, sanitizeClientError, scrubText } from "../../src/http/client-errors-sanitize.js";

const base: ClientErrorReport = {
  kind: "download",
  message: "boom",
  page: "/albums/abc",
  appVersion: "1.2.3",
};

describe("scrubText", () => {
  it("replaces a URL's query string and fragment", () => {
    expect(scrubText("fetch https://b.example/k.m4b?X-Amz-Signature=abc&x=1 failed")).toBe(
      "fetch https://b.example/k.m4b?… failed",
    );
    expect(scrubText("at https://app.example/#/books/1?token=t")).toBe("at https://app.example/?…");
    expect(scrubText("GET /api/stream?token=secret")).toBe("GET /api/stream?…");
  });

  it("is idempotent", () => {
    const once = scrubText("https://x.example/a?b=c#d");
    expect(scrubText(once)).toBe(once);
  });

  it("leaves ordinary punctuation alone", () => {
    expect(scrubText("What? Issue #5 is fixed")).toBe("What? Issue #5 is fixed");
  });

  it("redacts Bearer tokens", () => {
    expect(scrubText("Authorization: Bearer abc.DEF-123 rejected")).toBe(
      "Authorization: Bearer [redacted] rejected",
    );
    expect(scrubText("bearer sb_tok_999")).toBe("Bearer [redacted]");
  });

  it("redacts X-Amz remnants that lost their query string", () => {
    const s = scrubText("lost &X-Amz-Signature=deadbeef and X-Amz-Credential=AKIA%2F2026&more");
    expect(s).not.toContain("deadbeef");
    expect(s).not.toContain("AKIA");
    expect(s).toContain("X-Amz-Signature=[redacted]");
  });
});

describe("pathOnly", () => {
  it("strips query and fragment", () => {
    expect(pathOnly("/books/1?token=x#frag")).toBe("/books/1");
    expect(pathOnly("/books/1#frag")).toBe("/books/1");
    expect(pathOnly("/")).toBe("/");
  });
  it("reduces a full URL to its path", () => {
    expect(pathOnly("https://sb.example/library/2?a=b")).toBe("/library/2");
  });
  it("drops control characters", () => {
    expect(pathOnly("/a\nb")).toBe("/a b");
  });
});

describe("sanitizeClientError", () => {
  it("scrubs message, stack and string context values", () => {
    const out = sanitizeClientError({
      ...base,
      message: "failed https://s3.example/b/k?X-Amz-Signature=zzz",
      stack: "Error: x\n    at f (https://app.example/a.js?v=1:1:2)\n    at Bearer abc",
      page: "/albums/abc?token=t#x",
      context: { url: "https://s3.example/b?sig=1", n: 3, ok: true, none: null },
    });
    expect(out.message).toBe("failed https://s3.example/b/k?…");
    expect(out.stack).toBe(
      "Error: x\n    at f (https://app.example/a.js?…)\n    at Bearer [redacted]",
    );
    expect(out.page).toBe("/albums/abc");
    expect(out.context).toEqual({ url: "https://s3.example/b?…", n: 3, ok: true, none: null });
    expect(JSON.stringify(out)).not.toMatch(/zzz|sig=1|token=t/);
  });

  it("collapses control characters; only the stack keeps newlines", () => {
    const out = sanitizeClientError({
      ...base,
      message: "a\nb\u0000c\r\nd",
      stack: "l1\r\nl2\u0007\tl3\n\nl4",
      context: { "k\ney": "v\nw" },
    });
    expect(out.message).toBe("a b c d");
    expect(out.stack).toBe("l1 \nl2 l3\n\nl4");
    expect(out.context).toEqual({ "k ey": "v w" });
  });

  it("omits stack and context when absent", () => {
    const out = sanitizeClientError(base);
    expect(out).toEqual(base);
    expect("stack" in out).toBe(false);
    expect("context" in out).toBe(false);
  });
});
