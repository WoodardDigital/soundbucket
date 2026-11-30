import { ClientErrorReport } from "@soundbucket/api";
import { sanitizeClientError } from "../client-errors-sanitize.js";
import type { HttpContext } from "../context.js";
import { deviceLabel } from "../device.js";
import { parse } from "../errors.js";
import type { HttpApp } from "../session.js";

/** Room for a 4000-char stack and 12 context values, with slack for JSON escaping. */
const BODY_LIMIT = 16_384;

/**
 * App-side failures, written to the server log (never stored). Public so errors on the login page
 * arrive too; the session middleware still resolves a session when one is sent (and then applies
 * the CSRF rule to cookie requests), so a signed-in report carries the user id.
 */
export function clientErrorRoutes(app: HttpApp, h: HttpContext): void {
  const { svc } = h;

  app.post(
    "/api/client-errors",
    { bodyLimit: BODY_LIMIT, config: { public: true } },
    async (req, reply) => {
      const key = req.auth ? `s:${req.auth.session.id}` : `ip:${h.clientIp(req)}`;
      const r = svc.rateLimiters.clientErrors.hit(key);
      if (!r.allowed) h.refuse(req, "client_errors", r.retryAfterSec);

      const report = parse(ClientErrorReport, req.body);
      const { kind, message, stack, page, appVersion, context } = sanitizeClientError(report);
      h.deps.metrics.clientErrors.inc({ kind });
      req.log.warn(
        {
          clientError: { kind, message, stack, page, appVersion, context },
          user: req.auth?.user.id,
          device: deviceLabel(req.headers["user-agent"]),
        },
        "client error",
      );
      return reply.code(204).send();
    },
  );
}
