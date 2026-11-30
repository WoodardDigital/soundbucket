/**
 * Parse the folder a user typed or pasted (PHASE6-SPEC 6a.5): a Drive folder URL or a bare id, with
 * strict patterns. The result is only ever used as an id in an API path; it is not a URL to fetch.
 */
const ID = /^[A-Za-z0-9_-]{10,100}$/;
const MAX_INPUT = 2048;
const DRIVE_HOSTS = new Set(["drive.google.com", "docs.google.com"]);

export type FolderRef = { kind: "id"; id: string } | { kind: "root" } | { kind: "invalid" };

export function parseFolderRef(raw: string): FolderRef {
  const s = raw.trim();
  if (s === "" || s.length > MAX_INPUT) return { kind: "invalid" };
  if (s.toLowerCase() === "root") return { kind: "root" };
  if (ID.test(s)) return { kind: "id", id: s };
  let url: URL;
  try {
    url = new URL(s);
  } catch {
    return { kind: "invalid" };
  }
  if (url.protocol !== "https:" || !DRIVE_HOSTS.has(url.hostname) || url.username || url.password) {
    return { kind: "invalid" };
  }
  const m = /^\/(?:drive\/)?(?:u\/\d{1,2}\/)?folders\/([A-Za-z0-9_-]{10,100})\/?$/.exec(
    url.pathname,
  );
  const id = m?.[1] ?? url.searchParams.get("id") ?? "";
  if (id.toLowerCase() === "root") return { kind: "root" };
  return ID.test(id) ? { kind: "id", id } : { kind: "invalid" };
}
