import type {
  AdminOAuthConnectionsResponse,
  OAuthConnection,
  OAuthConnectionsResponse,
} from "@soundbucket/api";
import { requireUser } from "../../auth/authorize.js";
import type { OAuthClient, OAuthGrant } from "../../db/schema.js";
import type { HttpContext } from "../context.js";
import { notFound } from "../errors.js";
import type { HttpApp } from "../session.js";

const hostOf = (u: string): string | null => {
  try {
    return new URL(u).host;
  } catch {
    return null;
  }
};

const view = (g: OAuthGrant, c: OAuthClient): OAuthConnection => ({
  id: g.id,
  clientName: c.name,
  clientKind: c.metadataUrl ? "metadata" : "dynamic",
  clientHost: c.metadataUrl ? hostOf(c.metadataUrl) : null,
  scopes: g.scopes.split(" ").filter(Boolean),
  createdAt: g.createdAt,
  lastUsedAt: g.lastUsedAt,
});

/** Phase 9a.4: connected apps of the signed-in member, and the admin view of everyone's. */
export function connectionRoutes(app: HttpApp, h: HttpContext): void {
  const { svc } = h;

  app.get("/api/me/connections", async (req): Promise<OAuthConnectionsResponse> => {
    const { user } = requireUser(req);
    return {
      connections: svc.oauth.listGrants({ userId: user.id }).map((r) => view(r.grant, r.client)),
    };
  });

  app.delete<{ Params: { id: string } }>("/api/me/connections/:id", async (req) => {
    const { user } = requireUser(req);
    // Only your own; someone else's id looks exactly like a missing one.
    const g = svc.oauth.revokeGrant(req.params.id, user.id);
    if (!g) throw notFound("connection", "connection_not_found");
    h.audit(req, {
      action: "oauth.revoked",
      targetUserId: user.id,
      details: { connectionId: g.id, clientId: g.clientId, by: "self" },
    });
    return { ok: true };
  });

  app.get(
    "/api/admin/connections",
    async (): Promise<AdminOAuthConnectionsResponse> => ({
      connections: svc.oauth.listGrants().map((r) => ({
        ...view(r.grant, r.client),
        userId: r.user.id,
        username: r.user.username,
      })),
    }),
  );

  app.delete<{ Params: { id: string } }>("/api/admin/connections/:id", async (req) => {
    const g = svc.oauth.revokeGrant(req.params.id);
    if (!g) throw notFound("connection", "connection_not_found");
    h.audit(req, {
      action: "oauth.revoked",
      targetUserId: g.userId,
      details: { connectionId: g.id, clientId: g.clientId, by: "admin" },
    });
    return { ok: true };
  });
}
