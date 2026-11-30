import { createPrivateKey } from "node:crypto";

/** The two fields SoundBucket keeps from a service-account key file. Nothing else is ever stored. */
export interface ServiceAccountKey {
  client_email: string;
  private_key: string;
}

export const MAX_SA_KEY_BYTES = 16 * 1024;
const EMAIL = /^[a-z0-9-]+@[a-z0-9-]+\.iam\.gserviceaccount\.com$/;

export type SaKeyProblem =
  | "too_large"
  | "not_json"
  | "oauth_client_json"
  | "not_service_account"
  | "bad_email"
  | "bad_private_key";

export class ServiceAccountKeyError extends Error {
  constructor(readonly problem: SaKeyProblem) {
    super(`invalid service-account key: ${problem}`);
    this.name = "ServiceAccountKeyError";
  }
}

/**
 * Validate an uploaded key and strip it to `{client_email, private_key}`. The key's own `token_uri`,
 * `private_key_id`, `project_id` and `client_id` are discarded: the token endpoint is always our constant.
 */
export function validateServiceAccountKey(input: unknown): ServiceAccountKey {
  let obj: unknown = input;
  if (typeof input === "string") {
    if (Buffer.byteLength(input) > MAX_SA_KEY_BYTES) throw new ServiceAccountKeyError("too_large");
    try {
      obj = JSON.parse(input);
    } catch {
      throw new ServiceAccountKeyError("not_json");
    }
  } else if (typeof input === "object" && input !== null) {
    if (Buffer.byteLength(JSON.stringify(input)) > MAX_SA_KEY_BYTES) {
      throw new ServiceAccountKeyError("too_large");
    }
  }
  if (typeof obj !== "object" || obj === null || Array.isArray(obj)) {
    throw new ServiceAccountKeyError("not_json");
  }
  const o = obj as Record<string, unknown>;
  if ("installed" in o || "web" in o) throw new ServiceAccountKeyError("oauth_client_json");
  if (o.type !== "service_account") throw new ServiceAccountKeyError("not_service_account");
  const email = typeof o.client_email === "string" ? o.client_email.trim() : "";
  if (!EMAIL.test(email)) throw new ServiceAccountKeyError("bad_email");
  const pem = typeof o.private_key === "string" ? o.private_key : "";
  try {
    const key = createPrivateKey(pem);
    if (key.asymmetricKeyType !== "rsa") throw new Error("not rsa");
  } catch {
    throw new ServiceAccountKeyError("bad_private_key");
  }
  return { client_email: email, private_key: pem };
}
