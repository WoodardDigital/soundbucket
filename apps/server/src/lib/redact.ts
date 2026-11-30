/**
 * Presigned URLs carry a signature in their query string, and internal probe URLs (PHASE6-SPEC 6a.9)
 * carry a token in their path. Anything that might contain one (ffprobe stderr, error messages) goes
 * through here before it is logged, stored or returned.
 */
export function redactUrls(text: string): string {
  return text
    .replace(/\/p\/[0-9a-f]{32,}\//gi, "/p/[redacted]/")
    .replace(/(https?:\/\/[^\s"'<>?]*)\?[^\s"'<>]*/gi, "$1?[redacted]")
    .replace(/X-Amz-[A-Za-z-]+=[^\s&"'<>]*/gi, "X-Amz-[redacted]")
    .replace(/Signature=[0-9a-f]{16,}/gi, "Signature=[redacted]");
}
