/** Expected, caller-visible failures of the auth layer. `code` is stable for the API to map. */
export type AuthErrorCode =
  | "invalid_username"
  | "username_taken"
  | "user_not_found"
  | "last_admin"
  | "invalid_invite"
  | "invite_expired"
  | "invite_revoked"
  | "invite_used_up"
  | "unknown_library"
  | "invalid_role"
  | "library_not_found"
  | "invalid_prefix"
  | "prefix_overlap"
  | "library_in_use"
  | "library_limit"
  | "name_taken"
  | "invalid_name"
  | "invalid_book_layout"
  | "kind_immutable"
  | "setup_complete"
  | "invalid_setup_token";

export class AuthError extends Error {
  constructor(
    readonly code: AuthErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "AuthError";
  }
}

/** better-sqlite3 (possibly wrapped by drizzle) unique-constraint violation. */
export function isUniqueViolation(err: unknown): boolean {
  for (let e: unknown = err, i = 0; e && i < 4; i++, e = (e as { cause?: unknown }).cause) {
    const code = (e as { code?: unknown }).code;
    if (typeof code === "string" && code.startsWith("SQLITE_CONSTRAINT_")) {
      return code.includes("UNIQUE") || code.includes("PRIMARYKEY");
    }
  }
  return false;
}
