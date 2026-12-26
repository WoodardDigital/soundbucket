/**
 * Request fields and error codes of the account and admin endpoints that ask for a step-up (the
 * caller's own password, plus a current TOTP code when their account has two-factor sign-in).
 * Every field here is optional in the contract; the server decides when it is required and says
 * so with `step_up_required`.
 */
import { z } from "zod";
import { PasskeyProof } from "./passkeys.js";

/**
 * Step-up fields, accepted by `POST /api/admin/users/:id/password-reset`,
 * `POST /api/admin/users/:id/totp-reset`, `POST /api/admin/users` and `PATCH /api/admin/users/:id`
 * (required when `isAdmin: true` makes or promotes an admin) and `POST /api/admin/invites`
 * (required with `makeAdmin: true`).
 */
export const StepUpFields = z.object({
  /** The caller's own current password. */
  currentPassword: z.string().min(1).max(1024).optional(),
  /** A current code from the caller's authenticator; needed when their account has 2FA on. */
  totpCode: z.string().min(1).max(32).optional(),
  /**
   * A fresh passkey assertion (`POST /api/me/passkeys/step-up`), in place of the password and the
   * code. When sent, `currentPassword` and `totpCode` are ignored.
   */
  passkey: PasskeyProof.optional(),
});
export type StepUpFields = z.infer<typeof StepUpFields>;

/**
 * What a step-up accepts: the password, plus `totp` when the caller has 2FA on (both together).
 * `passkey` is listed when the caller has a passkey that works here: a passkey proof alone then
 * replaces the password and the code. Clients ignore values they do not know.
 */
export const StepUpFactor = z.enum(["password", "totp", "passkey"]);
export type StepUpFactor = z.infer<typeof StepUpFactor>;

/**
 * Error codes of a step-up (HTTP 403). The `error` object also carries `factors: StepUpFactor[]`.
 * - `step_up_required`: nothing (or not every factor) was sent: prompt, then repeat the request.
 * - `step_up_failed`: the password or the code was wrong (counted against the account's limits).
 * - `invalid_passkey`: a passkey proof failed (wrong passkey, used or expired ceremony); counted
 *   like a wrong password. Fetch new step-up options to try again.
 * - `self_target_refused`: an admin reset aimed at the caller's own account; use `/api/me/...`.
 */
export const StepUpErrorCode = z.enum([
  "step_up_required",
  "step_up_failed",
  "invalid_passkey",
  "self_target_refused",
]);
export type StepUpErrorCode = z.infer<typeof StepUpErrorCode>;

/** The `error` object of a step-up refusal. */
export const StepUpError = z.object({
  code: z.string(),
  message: z.string(),
  factors: z.array(StepUpFactor).optional(),
});
export type StepUpError = z.infer<typeof StepUpError>;

/** `POST /api/admin/users/:id/password-reset` and `.../totp-reset`. */
export const AdminResetBody = StepUpFields;
export type AdminResetBody = z.infer<typeof AdminResetBody>;

/**
 * `POST /api/me/recovery-codes`. `code` (a current TOTP code) is required by the server; without
 * it the answer is 403 `step_up_required` (`factors: ["password", "totp"]`), with a wrong one 403
 * `invalid_code`, with a wrong password 403 `invalid_credentials`. A `passkey` proof replaces both
 * (then `password` may be left out); a failed one answers 403 `invalid_passkey`.
 */
export const RecoveryCodesBody = z.object({
  password: z.string().min(1).max(1024).optional(),
  code: z.string().min(1).max(32).optional(),
  passkey: PasskeyProof.optional(),
});
export type RecoveryCodesBody = z.infer<typeof RecoveryCodesBody>;

/** Audit actions of step-ups (in addition to the existing ones). */
export const StepUpAuditAction = z.enum(["stepup.ok", "stepup.fail"]);
export type StepUpAuditAction = z.infer<typeof StepUpAuditAction>;
