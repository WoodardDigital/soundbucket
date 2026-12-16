import type { FastifyError, FastifyReply, FastifyRequest } from "fastify";
import { ZodError, type ZodType } from "zod";
import { AuthError, type AuthErrorCode } from "../auth/errors.js";
import { OAuthError } from "../auth/oauth.js";
import type { HttpApp } from "./session.js";

/** An expected API failure: becomes `{error: {code, message}}` with this status. */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly headers: Record<string, string> = {},
    /** Extra fields of the `error` object (for example `podcastId` of `already_subscribed`). */
    readonly extra: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = "HttpError";
  }
}

export const unauthorized = (message = "authentication required") =>
  new HttpError(401, "unauthorized", message);
export const forbidden = (message = "not allowed", code = "forbidden") =>
  new HttpError(403, code, message);
export const notFound = (what = "resource", code = "not_found") =>
  new HttpError(404, code, `${what} not found`);

export function tooManyRequests(retryAfterSec: number): HttpError {
  return new HttpError(429, "rate_limited", "too many attempts; try again later", {
    "retry-after": String(retryAfterSec),
  });
}

const AUTH_STATUS: Record<AuthErrorCode, number> = {
  invalid_username: 400,
  username_taken: 409,
  user_not_found: 404,
  last_admin: 409,
  invalid_invite: 404,
  invite_expired: 410,
  invite_revoked: 410,
  invite_used_up: 410,
  unknown_library: 400,
  invalid_role: 400,
  library_not_found: 404,
  invalid_prefix: 400,
  prefix_overlap: 409,
  library_in_use: 409,
  library_limit: 409,
  name_taken: 409,
  invalid_name: 400,
  invalid_book_layout: 400,
  kind_immutable: 400,
  setup_complete: 409,
  invalid_setup_token: 403,
};

/** Parse with a zod schema; a failure is a 400 `invalid_request` naming the first problem. */
export function parse<T>(schema: ZodType<T>, input: unknown): T {
  const res = schema.safeParse(input ?? {});
  if (res.success) return res.data;
  throw new HttpError(400, "invalid_request", describeZod(res.error));
}

function describeZod(err: ZodError): string {
  const i = err.issues[0];
  if (!i) return "invalid request";
  const path = i.path.join(".");
  return path ? `${path}: ${i.message}` : i.message;
}

interface ErrorBody {
  error: { code: string; message: string; [extra: string]: unknown };
}

/** Consistent `{error: {code, message}}` for every failure, including Fastify's own (404, bad JSON, ...). */
export function registerErrorHandling(
  app: HttpApp,
  web?: { fallback(req: FastifyRequest, reply: FastifyReply): boolean } | null,
): void {
  app.setNotFoundHandler((req, reply) => {
    if (web?.fallback(req, reply)) return;
    void reply
      .code(404)
      .send({ error: { code: "not_found", message: "not found" } } satisfies ErrorBody);
  });

  app.setErrorHandler((err: FastifyError | Error, req, reply) => {
    // `/oauth/*` speaks OAuth (RFC 6749 section 5.2), not our usual error shape.
    if ((req.routeOptions.url ?? "").startsWith("/oauth/")) {
      let status = 400;
      let error = "invalid_request";
      let description = "invalid request";
      if (err instanceof OAuthError) {
        status = err.status;
        error = err.error;
        description = err.message;
      } else if (err instanceof HttpError) {
        status = err.status;
        error = err.status === 429 ? "temporarily_unavailable" : "invalid_request";
        description = err.message;
        for (const [k, v] of Object.entries(err.headers)) reply.header(k, v);
      } else if (err instanceof ZodError) {
        description = describeZod(err);
      } else {
        const s = (err as FastifyError).statusCode;
        if (typeof s === "number" && s >= 400 && s < 500) {
          status = s;
          description = err.message;
        } else {
          req.log.error({ err }, "unhandled error");
          status = 500;
          error = "server_error";
          description = "internal error";
        }
      }
      void reply
        .code(status)
        .header("cache-control", "no-store")
        .send({ error, error_description: description });
      return;
    }
    let status: number;
    let code: string;
    let message: string;
    let extra: Record<string, unknown> = {};
    if (err instanceof HttpError) {
      status = err.status;
      code = err.code;
      message = err.message;
      extra = err.extra;
      for (const [k, v] of Object.entries(err.headers)) reply.header(k, v);
    } else if (err instanceof AuthError) {
      status = AUTH_STATUS[err.code] ?? 400;
      code = err.code;
      message = err.message;
    } else if (err instanceof ZodError) {
      status = 400;
      code = "invalid_request";
      message = describeZod(err);
    } else {
      const fe = err as FastifyError;
      const s = fe.statusCode;
      if (typeof s === "number" && s >= 400 && s < 500) {
        status = s;
        code =
          s === 413 ? "payload_too_large" : s === 415 ? "unsupported_media_type" : "bad_request";
        message = fe.message;
      } else {
        // Unexpected: log the detail, tell the client nothing.
        req.log.error({ err }, "unhandled error");
        status = 500;
        code = "internal_error";
        message = "internal error";
      }
    }
    void reply.code(status).send({ error: { ...extra, code, message } } satisfies ErrorBody);
  });
}
