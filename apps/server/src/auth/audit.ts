import { and, desc, eq, gte, lt, lte, or } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { type AuditEvent, auditEvents } from "../db/schema.js";
import type { Clock } from "./clock.js";

export const AUDIT_ACTIONS = [
  "login.ok",
  "login.fail",
  "mfa.ok",
  "mfa.fail",
  "logout",
  "setup",
  "password.change",
  "password.reset",
  "password.reset.create",
  "totp.begin",
  "totp.enrol",
  "totp.disable",
  "totp.reset",
  "recovery.use",
  "recovery.regenerate",
  "stepup.ok",
  "stepup.fail",
  "passkey.add",
  "passkey.rename",
  "passkey.remove",
  "passkey.counter_regression",
  "session.revoke",
  "user.create",
  "user.update",
  "user.disable",
  "user.enable",
  "invite.create",
  "invite.accept",
  "invite.revoke",
  "library.create",
  "library.update",
  "library.delete",
  "library.purge",
  "library.purge_failed",
  "library.scan",
  "import.abs",
  "grant.set",
  "grant.remove",
  "podcast.add",
  "podcast.update",
  "podcast.remove",
  "episode.pin",
  "segment.restore",
  "segment.delete",
  "segment.refresh",
  "youtube.enabled",
  "youtube.disabled",
  "youtube.settings",
  "youtube.cookies",
  "youtube.ytdlp_update",
  "youtube.unblock",
  "youtube.worker_create",
  "youtube.worker_rename",
  "youtube.worker_revoke",
  "youtube.worker_rotate",
  "youtube.worker_first_seen",
  "upload.complete",
  "upload.delete",
  "upload.abort_admin",
  "drive.connect",
  "drive.reconnect",
  "drive.disconnect",
  "drive.disconnect_admin",
  "drive.rename",
  "drive.library_create",
  "drive.share",
  "drive.unshare",
  "drive.credential_failed",
  "request.create",
  "request.approve",
  "request.reject",
  "request.cancel",
  "request.delete",
  "request.retry",
  "request.send_failed",
  "user.music_requests",
  "lidarr.webhook_auth_failed",
  "oauth.client_registered",
  "oauth.granted",
  "oauth.denied",
  "oauth.revoked",
  "oauth.refresh_reuse",
  "share.create",
  "share.revoke",
  "share.cache_clear",
  "mcp.write",
  "mcp.admin_read",
  "rate_limit",
] as const;
export type AuditAction = (typeof AUDIT_ACTIONS)[number];

export interface AuditInput {
  action: AuditAction;
  actorUserId?: string | null;
  targetUserId?: string | null;
  ip?: string | null;
  /** JSON-serialisable context. Never put secrets or tokens in here. */
  details?: Record<string, unknown>;
}

export interface AuditEntry extends Omit<AuditEvent, "detailsJson"> {
  details: Record<string, unknown> | null;
}

function parse(e: AuditEvent): AuditEntry {
  const { detailsJson, ...rest } = e;
  let details: Record<string, unknown> | null = null;
  if (detailsJson) {
    try {
      details = JSON.parse(detailsJson) as Record<string, unknown>;
    } catch {
      details = null;
    }
  }
  return { ...rest, details };
}

export function createAudit({ db, now }: { db: Db; now: Clock }) {
  return {
    append(input: AuditInput): void {
      db.insert(auditEvents)
        .values({
          at: now(),
          actorUserId: input.actorUserId ?? null,
          targetUserId: input.targetUserId ?? null,
          action: input.action,
          ip: input.ip ?? null,
          detailsJson: input.details ? JSON.stringify(input.details) : null,
        })
        .run();
    },

    /**
     * Newest first. `before` is the id cursor (exclusive); `nextBefore` is set when more rows
     * exist and is passed back as `before` to get the next page.
     */
    list(
      opts: {
        limit?: number;
        before?: number;
        action?: AuditAction;
        targetUserId?: string;
        /** Events by or about this user. */
        userId?: string;
        /** Epoch ms, inclusive. */
        since?: number;
        until?: number;
      } = {},
    ): { events: AuditEntry[]; nextBefore: number | null } {
      const limit = Math.min(Math.max(Math.trunc(opts.limit ?? 50), 1), 200);
      const rows = db
        .select()
        .from(auditEvents)
        .where(
          and(
            opts.before !== undefined ? lt(auditEvents.id, opts.before) : undefined,
            opts.action ? eq(auditEvents.action, opts.action) : undefined,
            opts.targetUserId ? eq(auditEvents.targetUserId, opts.targetUserId) : undefined,
            opts.userId
              ? or(
                  eq(auditEvents.actorUserId, opts.userId),
                  eq(auditEvents.targetUserId, opts.userId),
                )
              : undefined,
            opts.since !== undefined ? gte(auditEvents.at, opts.since) : undefined,
            opts.until !== undefined ? lte(auditEvents.at, opts.until) : undefined,
          ),
        )
        .orderBy(desc(auditEvents.id))
        .limit(limit + 1)
        .all();
      const page = rows.slice(0, limit);
      return {
        events: page.map(parse),
        nextBefore: rows.length > limit ? (page[page.length - 1]?.id ?? null) : null,
      };
    },

    /** Delete events older than `maxAgeDays`. Returns the number deleted. */
    prune(maxAgeDays: number): number {
      const cutoff = now() - maxAgeDays * 86_400_000;
      return db.delete(auditEvents).where(lt(auditEvents.at, cutoff)).run().changes;
    },
  };
}

export type AuditService = ReturnType<typeof createAudit>;
