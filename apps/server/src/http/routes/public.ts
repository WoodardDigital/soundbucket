import { z } from "zod";
import { hashPassword, validatePassword } from "../../auth/password.js";
import { passkeysRemaining } from "../../auth/step-up.js";
import { normalizeUsername } from "../../auth/users.js";
import type { HttpContext } from "../context.js";
import { HttpError, parse } from "../errors.js";
import type { HttpApp } from "../session.js";

const password = z.string().min(1).max(1024);

const acceptBody = z.object({
  username: z.string().min(1).max(64),
  password,
  displayName: z.string().trim().max(100).optional(),
  client: z.enum(["web", "device"]).default("web"),
  deviceName: z.string().trim().min(1).max(100).optional(),
});

const INVITE_STATUS = {
  expired: ["invite_expired", "this invite has expired"],
  revoked: ["invite_revoked", "this invite has been revoked"],
  used_up: ["invite_used_up", "this invite has already been used"],
} as const;

/** Invite acceptance and password resets: public, behind the shared per-IP limit. */
export function publicRoutes(app: HttpApp, h: HttpContext): void {
  const { svc } = h;
  const pub = { config: { public: true } };

  // The PWA chooses between Setup and Login with this. It reveals nothing else.
  app.get("/api/setup/status", pub, async (req) => {
    h.publicLimit(req);
    return { setupRequired: svc.setup.isNeeded() };
  });

  app.get<{ Params: { code: string } }>("/api/invites/:code", pub, async (req) => {
    h.publicLimit(req);
    const found = svc.invites.validate(req.params.code);
    // Never reveals grants or admin status, nor why an invite is unusable.
    if (found.status !== "ok" || !found.invite) return { valid: false, expiresAt: null };
    return { valid: true, expiresAt: found.invite.expiresAt };
  });

  app.post<{ Params: { code: string } }>("/api/invites/:code/accept", pub, async (req, reply) => {
    h.publicLimit(req);
    const body = parse(acceptBody, req.body);
    // Cheap checks before the expensive hash; accept() re-checks everything atomically.
    const found = svc.invites.validate(req.params.code);
    if (found.status === "unknown")
      throw new HttpError(404, "invite_not_found", "invite not found");
    if (found.status !== "ok") {
      const [code, message] = INVITE_STATUS[found.status];
      throw new HttpError(410, code, message);
    }
    const bad = validatePassword(body.password, normalizeUsername(body.username));
    if (bad) throw new HttpError(400, "invalid_password", bad);
    const passwordHash = await hashPassword(body.password);
    const { user, invite, grants } = svc.invites.accept({
      code: req.params.code,
      username: body.username,
      passwordHash,
      displayName: body.displayName,
    });
    h.audit(req, {
      action: "user.create",
      actorUserId: invite.createdBy,
      targetUserId: user.id,
      details: { via: "invite", inviteId: invite.id, isAdmin: user.isAdmin },
    });
    h.audit(req, {
      action: "invite.accept",
      actorUserId: user.id,
      targetUserId: user.id,
      details: { inviteId: invite.id, grants: grants.length, makeAdmin: invite.makeAdmin },
    });
    const { body: out } = h.startSession(req, reply, user, {
      kind: body.client,
      deviceName: body.deviceName,
    });
    return reply.code(201).send(out);
  });

  app.post<{ Params: { token: string } }>("/api/password-resets/:token", pub, async (req) => {
    h.publicLimit(req);
    const { newPassword } = parse(z.object({ newPassword: password }), req.body);
    const gone = () =>
      new HttpError(
        410,
        "invalid_reset_token",
        "this reset link is invalid, expired or already used",
      );
    const check = svc.resets.validate(req.params.token);
    if (!check.ok) throw gone();
    const target = svc.users.getById(check.userId);
    if (!target) throw gone();
    const bad = validatePassword(newPassword, target.username);
    if (bad) throw new HttpError(400, "invalid_password", bad);
    const res = svc.resets.consume(req.params.token, await hashPassword(newPassword));
    if (!res.ok) throw gone();
    h.audit(req, {
      action: "password.reset",
      actorUserId: null,
      targetUserId: res.userId,
    });
    // The reset does not remove passkeys: the page tells the member how many can still sign in.
    return { ok: true, passkeysRemaining: passkeysRemaining(h, res.userId) };
  });
}
