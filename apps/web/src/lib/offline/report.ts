/** What the download code tells the server about failures (see `client-errors.ts`). */
import { reportClientError } from "../client-errors";
import { DownloadError } from "./foreground";

export type DownloadTarget = "album" | "playlist" | "book" | "episode";

let unsupportedReported = false;

/**
 * A download the user started failed. Not reported: "quota" (the phone is full: an expected
 * condition) and "aborted" (the user paused or cancelled). "unsupported" tells us about old
 * browsers, so it goes out once per page load.
 */
export function reportDownloadFailure(err: unknown, target: DownloadTarget): void {
  const reason = err instanceof DownloadError ? err.kind : "other";
  if (reason === "quota" || reason === "aborted") return;
  if (reason === "unsupported") {
    if (unsupportedReported) return;
    unsupportedReported = true;
  }
  reportClientError("download", err, { target, reason });
}

interface Watched {
  status: string;
  via: string;
  error?: string;
}

/**
 * Report a download record that moves into "error" (a Background Fetch failure, or the foreground
 * retries ran out). Each reactive store calls `check` with its records on every sync; a record is
 * reported once, when it is seen leaving another status. Records already in "error" when first
 * seen (loaded from a previous session) are not reported: the service worker reported those.
 */
export function watchDownloadErrors<R extends Watched>(
  idOf: (r: R) => string,
  targetOf: (r: R) => DownloadTarget,
) {
  let prev = new Map<string, string>();
  return {
    check(records: readonly R[]): void {
      const next = new Map<string, string>();
      for (const r of records) {
        const id = idOf(r);
        next.set(id, r.status);
        const before = prev.get(id);
        if (r.status !== "error" || before === undefined || before === "error") continue;
        const target = targetOf(r);
        reportClientError(
          "download",
          `Download error (${target}, ${r.via}): ${r.error ?? "none"}`,
          {
            target,
            via: r.via,
            error: r.error ?? null,
          },
        );
      }
      prev = next;
    },
    reset(): void {
      prev = new Map();
    },
  };
}

/** Test hook. */
export function resetDownloadReports(): void {
  unsupportedReported = false;
}
