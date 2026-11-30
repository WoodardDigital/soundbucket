import type { PrefixProbe } from "./session.js";

const PREFIX_CHECK_TIMEOUT_MS = 5_000;

/**
 * Read-only: is there at least one object under the prefix? Anything else (empty prefix,
 * unreachable bucket) is a warning for the admin, never a refusal, and never a write. Shared by
 * the admin library routes and the `admin_create_library` MCP tool.
 */
export async function prefixWarnings(media: PrefixProbe, prefix: string): Promise<string[]> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const it = media.list(prefix)[Symbol.asyncIterator]();
    const first = await Promise.race([
      it.next(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("timed out")), PREFIX_CHECK_TIMEOUT_MS);
      }),
    ]);
    void it.return?.(undefined)?.catch(() => {});
    return first.done ? [`no objects found under prefix "${prefix}" in the media bucket`] : [];
  } catch (err) {
    return [
      `could not check the media bucket for objects under "${prefix}": ${err instanceof Error ? err.message : String(err)}`,
    ];
  } finally {
    clearTimeout(timer);
  }
}
