/** Match files the user chose again to the files of an open session (name + size). */
import type { UploadFile, UploadSession } from "@soundbucket/api";

export type ResumeMatch = {
  /** session file id -> chosen file */
  matched: Map<string, File>;
  /** chosen files that match nothing in the session (ignored) */
  unmatched: File[];
  /** session files that still need bytes and got no match */
  missing: UploadFile[];
};

/** A file still needs bytes when the server hasn't got all of it. */
export function needsBytes(f: Pick<UploadFile, "status">): boolean {
  return f.status === "pending" || f.status === "uploading";
}

export function matchFiles(
  session: Pick<UploadSession, "files">,
  chosen: readonly Pick<File, "name" | "size">[],
): ResumeMatch {
  const pool = [...chosen] as File[];
  const matched = new Map<string, File>();
  const missing: UploadFile[] = [];
  for (const sf of session.files) {
    if (!needsBytes(sf)) continue;
    const i = pool.findIndex((c) => c.name === sf.name && c.size === sf.size);
    if (i < 0) {
      missing.push(sf);
      continue;
    }
    matched.set(sf.id, pool.splice(i, 1)[0] as File);
  }
  return { matched, unmatched: pool, missing };
}
