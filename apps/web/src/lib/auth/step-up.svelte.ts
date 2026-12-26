/**
 * Step-up: asking the signed-in person to prove it is them again before an action that could take
 * over an account (an admin password or two-factor reset, making an admin). The server answers the
 * first try with 403 `step_up_required` and lists the `factors` it wants; `withStepUp` opens the
 * dialog (`StepUpDialog.svelte`, mounted once on the page), gets a proof, and repeats the call.
 *
 * A caller passes a function that takes the proof (or null on the first try) and makes the request:
 *
 *   await withStepUp((proof) => api.adminResetPassword(id, proofFields(proof)));
 *
 * A passkey assertion is the other kind of proof: when the server lists `passkey` in `factors`, the
 * dialog offers "Use a passkey instead" and a passkey alone replaces the password and the code.
 * Callers do not change. The proof lives only in the retry loop and the dialog's fields, which are
 * cleared when the dialog closes.
 */
import type { PasskeyProof, StepUpFields } from "@soundbucket/api";
import { ApiError } from "$lib/api/client";

/** What the dialog can ask for (the server's `factors`). */
export type StepUpFactor = "password" | "totp" | "passkey";

/** One piece of proof: the password (+ code), or a fresh passkey assertion standing for both. */
export type StepUpProof =
  | { kind: "password"; password: string; totpCode?: string }
  | { kind: "passkey"; passkey: PasskeyProof };

/** The request fields a proof turns into; `{}` for no proof, so it spreads into any body. */
export function proofFields(proof: StepUpProof | null): StepUpFields {
  if (!proof) return {};
  if (proof.kind === "passkey") return { passkey: proof.passkey };
  return {
    currentPassword: proof.password,
    ...(proof.totpCode ? { totpCode: proof.totpCode } : {}),
  };
}

/** The person closed the dialog: nothing was done. Callers drop it silently. */
export class StepUpCancelled extends Error {
  constructor() {
    super("step-up cancelled");
    this.name = "StepUpCancelled";
  }
}
export const isStepUpCancelled = (err: unknown): err is StepUpCancelled =>
  err instanceof StepUpCancelled;

export const WRONG_PROOF_TEXT = "Wrong password or code";
export const WRONG_PASSKEY_TEXT = "That passkey didn't work. Try again.";

/** What the dialog shows. */
export const stepUp = $state<{
  open: boolean;
  factors: StepUpFactor[];
  error: string | null;
  busy: boolean;
}>({ open: false, factors: ["password"], error: null, busy: false });

let waiting: ((proof: StepUpProof | null) => void) | null = null;

/** Called by the dialog: a proof to try, or null for Cancel. */
export function answerStepUp(proof: StepUpProof | null): void {
  const w = waiting;
  waiting = null;
  w?.(proof);
}

function ask(factors: StepUpFactor[], error: string | null): Promise<StepUpProof | null> {
  stepUp.factors = factors;
  stepUp.error = error;
  stepUp.busy = false;
  stepUp.open = true;
  return new Promise((resolve) => {
    waiting = resolve;
  });
}

/** One dialog at a time: a second step-up waits for the first to finish. */
let tail: Promise<unknown> = Promise.resolve();
function exclusive<T>(fn: () => Promise<T>): Promise<T> {
  const run = tail.then(fn);
  tail = run.catch(() => undefined);
  return run;
}

function close(): void {
  stepUp.open = false;
  stepUp.busy = false;
  stepUp.error = null;
}

function factorsOf(err: ApiError): StepUpFactor[] {
  const f = (err.factors ?? []).filter(
    (x): x is StepUpFactor => x === "password" || x === "totp" || x === "passkey",
  );
  return f.some((x) => x !== "passkey") ? f : ["password", ...f];
}

/**
 * Run `call` without proof; if the server asks for a step-up, ask the person and repeat it with the
 * proof until it works, they cancel (throws `StepUpCancelled`) or it fails for another reason
 * (that error is thrown and the dialog closes). A wrong password or code keeps the dialog open.
 */
export async function withStepUp<T>(call: (proof: StepUpProof | null) => Promise<T>): Promise<T> {
  let factors: StepUpFactor[];
  try {
    return await call(null);
  } catch (err) {
    if (!(err instanceof ApiError) || err.status !== 403 || err.code !== "step_up_required") {
      throw err;
    }
    factors = factorsOf(err);
  }
  return exclusive(() => promptLoop(call, factors));
}

async function promptLoop<T>(
  call: (proof: StepUpProof | null) => Promise<T>,
  start: StepUpFactor[],
): Promise<T> {
  let factors = start;
  let error: string | null = null;
  try {
    for (;;) {
      const proof = await ask(factors, error);
      if (!proof) throw new StepUpCancelled();
      stepUp.busy = true;
      try {
        return await call(proof);
      } catch (err) {
        if (err instanceof ApiError && err.status === 403) {
          if (err.code === "step_up_failed") {
            error = WRONG_PROOF_TEXT;
            if (err.factors) factors = factorsOf(err);
            continue;
          }
          // The ceremony is spent either way; the dialog prepares a new one.
          if (err.code === "invalid_passkey") {
            error = WRONG_PASSKEY_TEXT;
            continue;
          }
          if (err.code === "step_up_required") {
            error = null;
            factors = factorsOf(err);
            continue;
          }
        }
        throw err;
      }
    }
  } finally {
    close();
  }
}
