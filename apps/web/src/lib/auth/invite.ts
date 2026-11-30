/** Accepts a bare invite code or a full invite link: the last path segment is the code. */
export function inviteCode(input: string): string {
  const t = input
    .trim()
    .replace(/[?#].*$/, "")
    .replace(/\/+$/, "");
  return t.split("/").pop() ?? "";
}
