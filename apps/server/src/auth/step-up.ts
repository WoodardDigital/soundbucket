import type { AuthenticationResponseJSON, PasskeyProof } from "@soundbucket/api";
import type { FastifyRequest } from "fastify";
import type { Passkey, User } from "../db/schema.js";
import type { HttpContext } from "../http/context.js";
import { HttpError } from "../http/errors.js";
import { DecryptError } from "./crypto.js";
import { checkAssertion } from "./passkeys.js";

/**
 * Proof that the person at a signed-in session is the account holder, asked again before an
 * action that could take over an account: the current password plus, when the account has
 * two-factor sign-in, a fresh TOTP code; or a fresh passkey assertion, which stands for both.
 */
export type StepUpProof =
  | { kind: "password"; password: string; totpCode?: string }
  | { kind: "passkey"; ceremony: string; response: AuthenticationResponseJSON };

/** The request fields every step-up action accepts (optional in the API contract). */
export interface StepUpFields {
  currentPassword?: string;
  totpCode?: string;
  passkey?: PasskeyProof;
}

/** The proof carried by a request body, or null when it carries none. A passkey wins. */
export function proofFromBody(body: StepUpFields): StepUpProof | null {
  if (body.passkey !== undefined) {
    return { kind: "passkey", ceremony: body.passkey.ceremony, response: body.passkey.response };
  }
  if (body.currentPassword === undefined) return null;
  return { kind: "password", password: body.currentPassword, totpCode: body.totpCode };
}

export type StepUpFactorName = "password" | "totp" | "passkey";

/**
 * What a step-up accepts from this user (the `factors` of a `step_up_required` answer): the
 * password, plus the code with 2FA on; `passkey` when a passkey proof can replace them.
 */
export const stepUpFactors = (
  user: Pick<User, "totpEnabledAt">,
  hasPasskey = false,
): StepUpFactorName[] => [
  "password",
  ...(user.totpEnabledAt !== null ? (["totp"] as const) : []),
  ...(hasPasskey ? (["passkey"] as const) : []),
];

/** 403 `step_up_required`: nothing (or not enough) was sent; `factors` says what to ask for. */
export const stepUpRequired = (user: Pick<User, "totpEnabledAt">, hasPasskey = false) =>
  new HttpError(
    403,
    "step_up_required",
    "confirm with your password (and two-factor code) to do this",
    {},
    { factors: stepUpFactors(user, hasPasskey) },
  );

/** 403 `step_up_failed`: the password or the code was wrong. */
export const stepUpFailed = (user: Pick<User, "totpEnabledAt">, hasPasskey = false) =>
  new HttpError(
    403,
    "step_up_failed",
    "password or code is incorrect",
    {},
    {
      factors: stepUpFactors(user, hasPasskey),
    },
  );

/** 403 `invalid_passkey`: a passkey proof failed (any reason, the same answer). */
export const invalidPasskey = () =>
  new HttpError(403, "invalid_passkey", "the passkey could not be verified; try again");

/** Does this user have a passkey that works at the current address? */
export function hasUsablePasskey(h: HttpContext, userId: string): boolean {
  const rp = h.passkeyRp;
  return rp.available && h.svc.passkeys.countUsable(userId, rp.rpId) > 0;
}

/**
 * `passkeysRemaining` of the answers to a password change, reset-link use, TOTP disable or session
 * revoke: how many of the user's passkeys can still sign in here (0 when passkeys are off). None of
 * those actions removes a passkey, so clients tell the member to review them.
 */
export function passkeysRemaining(h: HttpContext, userId: string): number {
  const rp = h.passkeyRp;
  return rp.available ? h.svc.passkeys.countUsable(userId, rp.rpId) : 0;
}

/**
 * A verified assertion whose counter did not move forward: the credential may have been copied.
 * The row is kept, the use refused, one audit row and one warning written (internal id only).
 */
export function counterRegression(h: HttpContext, req: FastifyRequest, row: Passkey): void {
  h.audit(req, {
    action: "passkey.counter_regression",
    actorUserId: req.auth?.user.id ?? null,
    targetUserId: row.userId,
    details: { passkeyId: row.id },
  });
  h.logger.warn(
    { userId: row.userId, passkeyId: row.id },
    "passkey refused: its signature counter went backwards (possibly a copied authenticator)",
  );
}

/**
 * Check a passkey step-up proof for the signed-in user of `req`: a `stepup` ceremony of this user
 * and this session, an assertion by one of the user's passkeys for the current host, with user
 * verification. Fails closed with 403 `invalid_passkey`, counted like a wrong password.
 */
export async function verifyPasskeyProof(
  h: HttpContext,
  req: FastifyRequest,
  user: User,
  proof: { ceremony: string; response: AuthenticationResponseJSON },
  purpose: string,
): Promise<void> {
  const rp = h.passkeyRp;
  // Spend the ceremony first, whatever happens next: a proof is good for one action only.
  const ceremony = h.svc.passkeyCeremonies.take(proof.ceremony, "stepup");
  if (!rp.available) throw invalidPasskey();
  const guard = h.sensitive(req, user.id);
  guard.fail(); // reserved before the async verify, so parallel attempts are all counted
  const fail = (reason: string): never => {
    h.auditFailure(req, `stepup.fail\u0000${user.id}`, {
      action: "stepup.fail",
      targetUserId: user.id,
      details: { purpose, factor: "passkey", reason },
    });
    throw invalidPasskey();
  };
  if (!ceremony || ceremony.userId !== user.id || ceremony.sessionId !== req.auth?.session.id) {
    return fail("ceremony");
  }
  const row = h.svc.passkeys.findByCredential(proof.response.id, rp.rpId);
  if (!row || row.userId !== user.id) return fail("unknown_credential");
  const handle = proof.response.response.userHandle;
  if (handle && handle !== row.userHandle) return fail("user_handle");
  const res = await checkAssertion(rp, row, proof.response, ceremony.challenge);
  if (!res.ok) {
    if (res.reason === "counter") counterRegression(h, req, row);
    return fail(res.reason);
  }
  h.svc.passkeys.recordUse(row.id, { signCount: res.signCount, backedUp: res.backedUp });
  guard.ok();
}

/**
 * Check a step-up proof for the signed-in user of `req`. Throws 403 `step_up_required` when the
 * proof is missing or lacks a factor the account has, 403 `step_up_failed` when a factor is wrong
 * (audited as `stepup.fail`, rate limited like the other password re-checks), 429 once the limits
 * are used up. On success writes `stepup.ok` and returns.
 *
 * `purpose` names the action in the audit rows (for example `admin.password_reset`).
 */
export async function requireStepUp(
  h: HttpContext,
  req: FastifyRequest,
  user: User,
  proof: StepUpProof | null,
  purpose: string,
): Promise<void> {
  if (proof?.kind === "passkey") {
    await verifyPasskeyProof(h, req, user, proof, purpose);
    h.audit(req, {
      action: "stepup.ok",
      targetUserId: user.id,
      details: { purpose, factor: "passkey" },
    });
    return;
  }
  const needsTotp = user.totpEnabledAt !== null;
  if (!proof || (needsTotp && !proof.totpCode)) {
    throw stepUpRequired(user, hasUsablePasskey(h, user.id));
  }

  const fail = (factor: "password" | "totp"): never => {
    h.auditFailure(req, `stepup.fail\u0000${user.id}`, {
      action: "stepup.fail",
      targetUserId: user.id,
      details: { purpose, factor },
    });
    throw stepUpFailed(user, hasUsablePasskey(h, user.id));
  };

  // Refuse before an argon2 verify once the account has used up its wrong codes.
  const totpGuard = needsTotp ? h.totpAccount(req, user.id) : undefined;
  const guard = h.sensitive(req, user.id);
  guard.fail(); // reserved before the async verify, so parallel guesses are all counted
  // Same argon2 slots as login: a signed-in caller cannot take the whole thread pool either.
  const passwordOk = await h.checkPassword(req, proof.password, user.passwordHash, guard.undo);
  if (!passwordOk) fail("password");
  if (needsTotp) {
    let ok = false;
    try {
      ok = h.svc.mfa.verifyCode(user.id, proof.totpCode ?? "");
    } catch (err) {
      if (!(err instanceof DecryptError)) throw err;
      h.logger.error(
        { userId: user.id },
        "TOTP secret cannot be decrypted — SB_SECRET_KEY differs from the one used when it was enrolled",
      );
    }
    if (!ok) {
      totpGuard?.fail();
      fail("totp");
    }
  }
  guard.ok();
  h.audit(req, { action: "stepup.ok", targetUserId: user.id, details: { purpose } });
}
