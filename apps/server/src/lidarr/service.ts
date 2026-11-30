import type { MusicRequestView } from "@soundbucket/api";
import { and, desc, eq, inArray, lt, or, sql } from "drizzle-orm";
import { z } from "zod";
import type { AuditService } from "../auth/audit.js";
import { isUniqueViolation } from "../auth/errors.js";
import type { LibrariesService } from "../auth/libraries.js";
import type { LidarrSettings } from "../config.js";
import { type Db, immediate } from "../db/client.js";
import {
  libraries,
  type MusicRequest,
  type MusicRequestStatus,
  musicRequests,
  musicRequestWatchers,
  OPEN_REQUEST_STATUSES,
  type User,
  users,
} from "../db/schema.js";
import { HttpError, notFound } from "../http/errors.js";
import type { Logger } from "../lib/logger.js";
import type { ScanService } from "../scan/service.js";
import { type LidarrAlbum, type LidarrClient, LidarrError } from "./client.js";
import { allowedCoverUrl, coverProxyPath } from "./covers.js";
import type { LidarrMetrics } from "./metrics.js";
import { mapLidarrPaths, ulid } from "./paths.js";

export type RequestsView = MusicRequestView;
type Mode = "off" | "approval" | "auto";

const DAY_MS = 86_400_000;
const MBID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SEARCH_TYPES = new Set(["album", "ep", "single"]);
const POLL_BATCH = 20;
const LAST_WEBHOOK_KEY = "lidarr_last_webhook";

/** Statuses a webhook or poll may still move forward (not yet imported or finished). */
const IN_FLIGHT = ["sent", "downloading", "stalled"] as const;
/** Statuses watched for a library match. */
const MATCHABLE = ["sent", "downloading", "imported", "stalled"] as const;

export interface LidarrServiceDeps {
  db: Db;
  config: LidarrSettings;
  client: LidarrClient;
  libraries: Pick<LibrariesService, "roleFor" | "getGrant" | "get">;
  scans: Pick<ScanService, "start" | "startScoped" | "onRunFinished">;
  audit: Pick<AuditService, "append">;
  logger: Logger;
  metrics: { lidarr: LidarrMetrics };
  now: () => number;
  /** Timers for follow-up scans; real (unref'd) timers when omitted. */
  timers?: RescanTimers;
}

/** The timer pair the follow-up scans use, injectable for tests. */
export interface RescanTimers {
  set(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

const realTimers: RescanTimers = {
  set: (fn, ms) => {
    const t = setTimeout(fn, ms);
    t.unref?.();
    return t;
  },
  clear: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

/** Most folder sets with follow-up scans pending at once; the oldest is dropped beyond this. */
const MAX_PENDING_RESCANS = 200;

/** Human-safe message for an admin; never Lidarr's body. */
const sanitize = (err: unknown): string =>
  err instanceof LidarrError ? err.message.slice(0, 200) : "internal error";

/** A Lidarr failure as the API shows it to a member: one code, no detail. */
export function toHttpError(err: unknown): HttpError {
  if (err instanceof HttpError) return err;
  return new HttpError(
    503,
    "lidarr_unavailable",
    "Requests are unavailable right now. Try again later.",
  );
}

// Lidarr 3.x (NzbDrone.Core/Notifications/Webhook): Grab and Test carry `albums[]`; Download and
// AlbumDelete carry one `album`; album objects name the release group MBID `mbId`. Retag carries one
// `trackFile`; Rename carries `renamedTrackFiles[]`; ImportFailure carries no album.
const WebhookAlbum = z.looseObject({
  id: z.coerce.number().nullish(),
  mbId: z.string().nullish(),
});
const WebhookFile = z.looseObject({ path: z.string().nullish() });
const WebhookPayload = z.looseObject({
  eventType: z.string().optional(),
  artist: z.looseObject({ path: z.string().nullish() }).nullish(),
  albums: z.array(WebhookAlbum).nullish(),
  album: WebhookAlbum.nullish(),
  trackFiles: z.array(WebhookFile).nullish(),
  trackFile: WebhookFile.nullish(),
  renamedTrackFiles: z.array(WebhookFile).nullish(),
  isUpgrade: z.boolean().nullish(),
});

export interface Actor {
  user: User;
}

/** Statuses in which the requester may delete their own request (approvers may delete any). */
const REQUESTER_DELETABLE: readonly MusicRequestStatus[] = [
  "pending_approval",
  "available",
  "rejected",
  "cancelled",
  "failed",
];

export class LidarrService {
  private readonly sending = new Set<string>();
  private readonly progress = new Map<string, number>();
  /** Pending follow-up scans by folder set (sorted folders joined by a newline). */
  private readonly rescans = new Map<string, unknown[]>();

  constructor(private readonly d: LidarrServiceDeps) {}

  get enabled(): boolean {
    return this.d.config.enabled;
  }
  get libraryId(): string {
    return this.d.config.libraryId as string;
  }
  get webhookEnabled(): boolean {
    return Boolean(this.d.config.webhookPassword);
  }
  get settings(): LidarrSettings {
    return this.d.config;
  }

  /** Start matching imported albums after every scan of the library. Returns the detach function. */
  attach(): () => void {
    const detach = this.d.scans.onRunFinished((run) => {
      if (run.libraryId === this.libraryId && run.status === "ok") this.matchAvailable();
    });
    return () => {
      detach();
      this.cancelRescans();
    };
  }

  /** Follow-up scans waiting to run, by folder set. For the admin status and tests. */
  pendingRescans(): number {
    return this.rescans.size;
  }

  /** Drop every pending follow-up scan (shutdown). */
  cancelRescans(): void {
    const timers = this.d.timers ?? realTimers;
    for (const handles of this.rescans.values()) for (const h of handles) timers.clear(h);
    this.rescans.clear();
  }

  /**
   * Scan `folders` again at each `rescanMinutes` mark. Lidarr announces an import as soon as it has
   * written the files to its root folder; when that folder is a bucket mount or synced to the bucket,
   * the upload finishes later, and the scan the webhook started finds nothing yet. A new webhook for
   * the same folders restarts the schedule.
   */
  private scheduleRescans(folders: string[]): void {
    const minutes = this.d.config.rescanMinutes ?? [];
    if (minutes.length === 0 || folders.length === 0) return;
    const timers = this.d.timers ?? realTimers;
    const key = [...folders].sort().join("\n");
    const prev = this.rescans.get(key);
    if (prev) {
      for (const h of prev) timers.clear(h);
      this.rescans.delete(key);
    }
    if (this.rescans.size >= MAX_PENDING_RESCANS) {
      const oldest = this.rescans.keys().next().value as string;
      for (const h of this.rescans.get(oldest) ?? []) timers.clear(h);
      this.rescans.delete(oldest);
    }
    const lib = { id: this.libraryId };
    const last = minutes.length - 1;
    const handles = minutes.map((m, i) =>
      timers.set(() => {
        if (i === last) this.rescans.delete(key);
        try {
          this.d.scans.startScoped(lib, folders, { trigger: "lidarr" });
          this.d.logger.debug({ folders: folders.length, minutes: m }, "Lidarr follow-up scan");
        } catch (err) {
          this.d.logger.warn({ err }, "Lidarr follow-up scan could not start");
        }
      }, m * 60_000),
    );
    this.rescans.set(key, handles);
  }

  // --- who can do what -------------------------------------------------------------------------

  modeFor(user: Pick<User, "isAdmin" | "musicRequests">): Mode {
    return user.isAdmin ? "auto" : user.musicRequests;
  }

  /** A mode other than `off` and any grant on the Lidarr library (admins count as granted). */
  canRequest(user: User): boolean {
    if (user.disabledAt !== null) return false;
    if (this.modeFor(user) === "off") return false;
    return this.d.libraries.roleFor(user.id, this.libraryId) !== null;
  }

  /** Server admins and library admins of the Lidarr library. */
  isApprover(user: User): boolean {
    return this.d.libraries.roleFor(user.id, this.libraryId) === "library_admin";
  }

  private perDayLimit(user: User): number {
    return user.musicRequestsPerDay ?? this.d.config.requestsPerDay;
  }

  remainingToday(user: User): number | null {
    if (user.isAdmin) return null;
    const used = this.createdSince(user.id, this.d.now() - DAY_MS);
    return Math.max(0, this.perDayLimit(user) - used);
  }

  private createdSince(userId: string, since: number): number {
    return (
      this.d.db
        .select({ n: sql<number>`count(*)` })
        .from(musicRequests)
        .where(and(eq(musicRequests.userId, userId), sql`${musicRequests.createdAt} >= ${since}`))
        .get()?.n ?? 0
    );
  }

  config(user: User) {
    const can = this.canRequest(user);
    return {
      enabled: true,
      canRequest: can,
      mode: this.modeFor(user),
      remainingToday: can ? this.remainingToday(user) : null,
      maxOpen: this.d.config.maxOpen,
      canApprove: this.isApprover(user),
    };
  }

  assertCanRequest(user: User): void {
    if (!this.canRequest(user)) {
      throw new HttpError(403, "requests_not_allowed", "you are not allowed to request albums");
    }
  }

  // --- library and request lookups ------------------------------------------------------------

  /** The SoundBucket album with this release-group MBID in the Lidarr library, when present. */
  itemForMbid(mbid: string): string | null {
    const row = this.d.db.get<{ id: string }>(
      sql`SELECT a.item_id AS id FROM albums a JOIN items i ON i.id = a.item_id
          WHERE i.library_id = ${this.libraryId} AND a.mbid_release_group = ${mbid}
            AND i.missing_since IS NULL LIMIT 1`,
    );
    return row?.id ?? null;
  }

  private openRequest(mbid: string): MusicRequest | undefined {
    return this.d.db
      .select()
      .from(musicRequests)
      .where(
        and(
          eq(musicRequests.mbidReleaseGroup, mbid),
          inArray(musicRequests.status, [...OPEN_REQUEST_STATUSES]),
        ),
      )
      .get();
  }

  private row(id: string): MusicRequest | undefined {
    return this.d.db.select().from(musicRequests).where(eq(musicRequests.id, id)).get();
  }

  private mustRow(id: string): MusicRequest {
    const r = this.row(id);
    if (!r) throw notFound("request", "request_not_found");
    return r;
  }

  private isWatcher(id: string, userId: string): boolean {
    return (
      this.d.db
        .select({ x: musicRequestWatchers.userId })
        .from(musicRequestWatchers)
        .where(and(eq(musicRequestWatchers.requestId, id), eq(musicRequestWatchers.userId, userId)))
        .get() !== undefined
    );
  }

  private update(id: string, patch: Partial<typeof musicRequests.$inferInsert>): void {
    this.d.db
      .update(musicRequests)
      .set({ ...patch, updatedAt: this.d.now() })
      .where(eq(musicRequests.id, id))
      .run();
  }

  /** Move a request only if it is still in one of `from` (a race loses quietly). */
  private transition(
    id: string,
    from: readonly MusicRequestStatus[],
    patch: Partial<typeof musicRequests.$inferInsert>,
  ): boolean {
    return (
      this.d.db
        .update(musicRequests)
        .set({ ...patch, updatedAt: this.d.now() })
        .where(and(eq(musicRequests.id, id), inArray(musicRequests.status, [...from])))
        .run().changes === 1
    );
  }

  // --- views -----------------------------------------------------------------------------------

  view(r: MusicRequest, viewer: User, opts: { approver?: boolean } = {}): RequestsView {
    const approver = opts.approver ?? this.isApprover(viewer);
    let requester: { id: string; username: string } | null = null;
    if (approver && r.userId) {
      const u = this.d.db
        .select({ id: users.id, username: users.username })
        .from(users)
        .where(eq(users.id, r.userId))
        .get();
      requester = u ?? null;
    }
    const progress = r.status === "downloading" ? (this.progress.get(r.id) ?? null) : undefined;
    return {
      id: r.id,
      mbid: r.mbidReleaseGroup,
      title: r.title,
      artist: r.artistName,
      year: r.year,
      type: r.albumType,
      cover: coverProxyPath(r.coverUrl),
      status: r.status,
      ...(progress !== undefined ? { progress } : {}),
      itemId: r.itemId,
      reason: r.reason,
      ...(approver ? { error: r.error, requester } : {}),
      mine: r.userId === viewer.id,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
      sentAt: r.sentAt,
      availableAt: r.availableAt,
    };
  }

  // --- search ---------------------------------------------------------------------------------

  async search(user: User, q: string) {
    this.assertCanRequest(user);
    let found: LidarrAlbum[];
    try {
      found = await this.d.client.lookupAlbums(q);
    } catch (err) {
      this.noteReach(err);
      throw toHttpError(err);
    }
    this.d.metrics.lidarr.up.set(1);
    const out = [];
    for (const a of found) {
      const type = (a.albumType ?? "").toLowerCase();
      if (!SEARCH_TYPES.has(type) || !MBID.test(a.mbid)) continue;
      const open = this.openRequest(a.mbid);
      out.push({
        mbid: a.mbid,
        title: a.title,
        artist: a.artistName,
        year: a.year,
        type: a.albumType,
        secondaryTypes: a.secondaryTypes,
        cover: coverProxyPath(a.coverUrl),
        inLibrary: this.itemForMbid(a.mbid),
        request: open ? { id: open.id, status: open.status } : null,
      });
      if (out.length >= 25) break;
    }
    return { results: out };
  }

  // --- create ---------------------------------------------------------------------------------

  async create(user: User, rawMbid: string): Promise<{ request: MusicRequest; joined: boolean }> {
    this.assertCanRequest(user);
    const mbid = rawMbid.trim().toLowerCase();
    if (!MBID.test(mbid)) throw new HttpError(400, "invalid_request", "mbid: not a MusicBrainz id");

    const inLibrary = this.itemForMbid(mbid);
    if (inLibrary) {
      throw new HttpError(
        409,
        "already_in_library",
        "this album is already in the library",
        {},
        { itemId: inLibrary },
      );
    }
    const existing = this.openRequest(mbid);
    if (existing) return { request: this.join(existing, user), joined: true };

    // Never trust client fields: the album comes from Lidarr's lookup.
    let album: LidarrAlbum | null;
    try {
      album = await this.d.client.lookupAlbum(mbid);
    } catch (err) {
      this.noteReach(err);
      throw toHttpError(err);
    }
    if (!album) throw notFound("album", "album_not_found");
    const type = (album.albumType ?? "").toLowerCase();
    if (!SEARCH_TYPES.has(type)) {
      throw new HttpError(400, "album_type_not_supported", "only albums, EPs and singles");
    }

    const mode = this.modeFor(user);
    const t = this.d.now();
    const id = ulid(t);
    try {
      const outcome = immediate<{ joined: MusicRequest } | { created: MusicRequest }>(
        this.d.db,
        (tx) => {
          const open = tx
            .select()
            .from(musicRequests)
            .where(
              and(
                eq(musicRequests.mbidReleaseGroup, mbid),
                inArray(musicRequests.status, [...OPEN_REQUEST_STATUSES]),
              ),
            )
            .get();
          if (open) return { joined: open };
          if (!user.isAdmin) {
            const count = tx
              .select({ n: sql<number>`count(*)` })
              .from(musicRequests)
              .where(
                and(
                  eq(musicRequests.userId, user.id),
                  sql`${musicRequests.createdAt} >= ${t - DAY_MS}`,
                ),
              )
              .get()?.n;
            if ((count ?? 0) >= this.perDayLimit(user)) {
              throw new HttpError(
                429,
                "request_quota",
                "request limit for today reached; try again tomorrow",
              );
            }
            const openN = tx
              .select({ n: sql<number>`count(*)` })
              .from(musicRequests)
              .where(
                and(
                  eq(musicRequests.userId, user.id),
                  inArray(musicRequests.status, [...OPEN_REQUEST_STATUSES]),
                ),
              )
              .get()?.n;
            if ((openN ?? 0) >= this.d.config.maxOpen) {
              throw new HttpError(
                429,
                "too_many_open_requests",
                "too many open requests; wait for some to finish",
              );
            }
          }
          const row = tx
            .insert(musicRequests)
            .values({
              id,
              userId: user.id,
              mbidReleaseGroup: mbid,
              title: album.title.slice(0, 300),
              artistName: album.artistName.slice(0, 300),
              year: album.year,
              albumType: album.albumType,
              coverUrl: allowedCoverUrl(album.coverUrl),
              // `auto` is claimed as `sent` straight away so a double-click cannot send twice.
              status: mode === "auto" ? "sent" : "pending_approval",
              createdAt: t,
              updatedAt: t,
            })
            .returning()
            .get();
          if (!row) throw new Error("insert returned no row");
          return { created: row };
        },
      );
      if ("joined" in outcome) {
        return { request: this.join(outcome.joined, user), joined: true };
      }
      if (mode === "auto") await this.send(outcome.created, album);
      return { request: this.mustRow(id), joined: false };
    } catch (err) {
      if (isUniqueViolation(err)) {
        const open = this.openRequest(mbid);
        if (open) return { request: this.join(open, user), joined: true };
      }
      throw err;
    }
  }

  private join(r: MusicRequest, user: User): MusicRequest {
    if (r.userId !== user.id) {
      this.d.db
        .insert(musicRequestWatchers)
        .values({ requestId: r.id, userId: user.id })
        .onConflictDoNothing()
        .run();
    }
    return r;
  }

  // --- sending ---------------------------------------------------------------------------------

  /**
   * Hand a claimed request (`sent`) to Lidarr. Idempotent: Lidarr is asked first, so a retry after
   * a timeout monitors and searches instead of adding twice. Any failure leaves the request `failed`.
   */
  async send(r: MusicRequest, knownAlbum?: LidarrAlbum): Promise<void> {
    this.sending.add(r.id);
    try {
      const existing = await this.d.client.findAlbum(r.mbidReleaseGroup);
      let albumId: number | null = null;
      if (existing) {
        albumId = existing.id;
        if (existing.totalTrackCount > 0 && existing.trackFileCount >= existing.totalTrackCount) {
          // Lidarr already has every track: it is likely just not scanned yet.
          this.update(r.id, {
            status: "imported",
            lidarrAlbumId: existing.id,
            sentAt: this.d.now(),
            error: null,
          });
          this.d.scans.start({ id: this.libraryId }, { trigger: "lidarr" });
          this.d.metrics.lidarr.up.set(1);
          return;
        }
        await this.d.client.monitorAlbum(existing.id);
        await this.d.client.searchAlbum(existing.id);
      } else {
        const album = knownAlbum ?? (await this.d.client.lookupAlbum(r.mbidReleaseGroup));
        if (!album) {
          throw new LidarrError("lidarr_error", "Lidarr's lookup no longer knows this album");
        }
        albumId = await this.d.client.addAlbum(album);
        if (albumId !== null) {
          // For a new artist Lidarr skips its own "search for new album" (it runs its refresh path
          // instead), so make sure the album is monitored and searched.
          await this.d.client.monitorAlbum(albumId);
          await this.d.client.searchAlbum(albumId);
        }
      }
      this.update(r.id, {
        status: "sent",
        lidarrAlbumId: albumId,
        sentAt: this.d.now(),
        error: null,
      });
      this.d.metrics.lidarr.up.set(1);
    } catch (err) {
      this.noteReach(err);
      this.update(r.id, { status: "failed", error: sanitize(err) });
      this.d.logger.warn(
        { requestId: r.id, code: err instanceof LidarrError ? err.code : "internal" },
        "could not send album request to Lidarr",
      );
      this.d.audit.append({
        action: "request.send_failed",
        actorUserId: null,
        targetUserId: r.userId,
        details: { requestId: r.id, code: err instanceof LidarrError ? err.code : "internal" },
      });
    } finally {
      this.sending.delete(r.id);
    }
  }

  isSending(id: string): boolean {
    return this.sending.has(id);
  }

  private noteReach(err: unknown): void {
    if (err instanceof LidarrError && err.code === "lidarr_unavailable") {
      this.d.metrics.lidarr.up.set(0);
    }
  }

  // --- approver actions ----------------------------------------------------------------------

  private requireApprover(user: User): void {
    if (!this.isApprover(user)) {
      throw new HttpError(403, "forbidden", "only approvers can do this");
    }
  }

  async approve(user: User, id: string): Promise<MusicRequest> {
    this.requireApprover(user);
    const r = this.mustRow(id);
    const claimed = this.transition(id, ["pending_approval"], {
      status: "sent",
      decidedBy: user.id,
      decidedAt: this.d.now(),
      reason: null,
    });
    if (!claimed) throw this.wrongState(r);
    await this.send(this.mustRow(id));
    return this.mustRow(id);
  }

  reject(user: User, id: string, reason?: string): MusicRequest {
    this.requireApprover(user);
    const r = this.mustRow(id);
    const ok = this.transition(id, ["pending_approval"], {
      status: "rejected",
      decidedBy: user.id,
      decidedAt: this.d.now(),
      reason: reason?.trim() ? reason.trim().slice(0, 200) : null,
    });
    if (!ok) throw this.wrongState(r);
    return this.mustRow(id);
  }

  /** The requester while `pending_approval`; approvers any time before `available`. */
  cancel(user: User, id: string): MusicRequest {
    const r = this.mustRow(id);
    const approver = this.isApprover(user);
    if (!approver && !(r.userId === user.id || this.isWatcher(id, user.id))) {
      throw notFound("request", "request_not_found");
    }
    if (!approver) {
      if (r.userId !== user.id || r.status !== "pending_approval") {
        throw new HttpError(
          403,
          "forbidden",
          "you can only cancel your own request while it waits for approval",
        );
      }
    }
    // Rule 4: nothing in Lidarr is unmonitored or deleted; only this row changes.
    const ok = this.transition(
      id,
      ["pending_approval", "sent", "downloading", "imported", "stalled", "failed"],
      { status: "cancelled" },
    );
    if (!ok) throw this.wrongState(r);
    this.progress.delete(id);
    return this.mustRow(id);
  }

  /**
   * Remove the row (watchers go with it by cascade). Approvers: any status. The requester: only a
   * request that is not in flight (`pending_approval` or finished). Returns the status it had.
   */
  delete(user: User, id: string): MusicRequestStatus {
    const r = this.mustRow(id);
    if (!this.isApprover(user)) {
      if (r.userId !== user.id) throw notFound("request", "request_not_found");
      if (!REQUESTER_DELETABLE.includes(r.status)) {
        throw new HttpError(
          403,
          "forbidden",
          "this request is still being worked on; ask an admin to remove it",
        );
      }
    }
    // Rule 4: nothing in Lidarr is unmonitored or deleted; only this row goes.
    this.d.db.delete(musicRequests).where(eq(musicRequests.id, id)).run();
    this.progress.delete(id);
    return r.status;
  }

  async retry(user: User, id: string): Promise<MusicRequest> {
    this.requireApprover(user);
    const r = this.mustRow(id);
    try {
      const ok = this.transition(id, ["failed", "stalled"], {
        status: "sent",
        error: null,
        decidedBy: r.decidedBy ?? user.id,
        decidedAt: r.decidedAt ?? this.d.now(),
      });
      if (!ok) throw this.wrongState(r);
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw new HttpError(
          409,
          "already_requested",
          "another request for this album is already open",
        );
      }
      throw err;
    }
    await this.send(this.mustRow(id));
    return this.mustRow(id);
  }

  private wrongState(r: MusicRequest): HttpError {
    return new HttpError(409, "invalid_state", `the request is ${r.status}`);
  }

  // --- reading ---------------------------------------------------------------------------------

  list(
    user: User,
    q: { mine: boolean; status?: MusicRequestStatus; limit: number; cursor?: string },
  ): { requests: MusicRequest[]; nextCursor: string | null } {
    const approver = this.isApprover(user);
    const own = or(
      eq(musicRequests.userId, user.id),
      sql`${musicRequests.id} IN (SELECT request_id FROM music_request_watchers WHERE user_id = ${user.id})`,
    );
    const rows = this.d.db
      .select()
      .from(musicRequests)
      .where(
        and(
          approver && !q.mine ? undefined : own,
          q.status ? eq(musicRequests.status, q.status) : undefined,
          q.cursor ? lt(musicRequests.id, q.cursor) : undefined,
        ),
      )
      .orderBy(desc(musicRequests.id))
      .limit(q.limit + 1)
      .all();
    const page = rows.slice(0, q.limit);
    return {
      requests: page,
      nextCursor: rows.length > q.limit ? (page[page.length - 1]?.id ?? null) : null,
    };
  }

  get(user: User, id: string): MusicRequest {
    const r = this.row(id);
    if (!r) throw notFound("request", "request_not_found");
    if (!this.isApprover(user) && r.userId !== user.id && !this.isWatcher(id, user.id)) {
      throw notFound("request", "request_not_found");
    }
    return r;
  }

  // --- matching to the library -----------------------------------------------------------------

  /** Open requests whose album now exists in the library become `available`. */
  matchAvailable(): number {
    const open = this.d.db
      .select()
      .from(musicRequests)
      .where(inArray(musicRequests.status, [...MATCHABLE]))
      .all();
    let n = 0;
    for (const r of open) {
      let itemId = this.itemForMbid(r.mbidReleaseGroup);
      if (!itemId) {
        // Weak fallback for albums scanned without a MusicBrainz tag.
        itemId =
          this.d.db.get<{ id: string }>(
            sql`SELECT a.item_id AS id FROM albums a
                JOIN items i ON i.id = a.item_id
                JOIN artists ar ON ar.id = a.album_artist_id
                WHERE i.library_id = ${this.libraryId} AND i.missing_since IS NULL
                  AND lower(ar.name) = lower(${r.artistName}) AND lower(i.title) = lower(${r.title})
                LIMIT 1`,
          )?.id ?? null;
        if (itemId) {
          this.d.logger.info(
            { requestId: r.id },
            "request matched by artist and title (weak match)",
          );
        }
      }
      if (!itemId) continue;
      if (
        this.transition(r.id, MATCHABLE, {
          status: "available",
          itemId,
          availableAt: this.d.now(),
          error: null,
        })
      ) {
        this.progress.delete(r.id);
        n++;
      }
    }
    return n;
  }

  // --- webhook ---------------------------------------------------------------------------------

  private recordWebhook(event: string): void {
    const value = JSON.stringify({ at: this.d.now(), event: event.slice(0, 40) });
    this.d.db.run(
      sql`INSERT INTO app_settings (key, value) VALUES (${LAST_WEBHOOK_KEY}, ${value})
          ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    );
  }

  lastWebhook(): { at: number; event: string } | null {
    const row = this.d.db.get<{ value: string }>(
      sql`SELECT value FROM app_settings WHERE key = ${LAST_WEBHOOK_KEY}`,
    );
    if (!row) return null;
    try {
      const v = JSON.parse(row.value) as { at?: unknown; event?: unknown };
      return typeof v.at === "number" && typeof v.event === "string"
        ? { at: v.at, event: v.event }
        : null;
    } catch {
      return null;
    }
  }

  /** Process one authenticated webhook delivery. Never blocks on a scan. */
  handleWebhook(body: unknown): {
    status: 200 | 202;
    body: Record<string, unknown>;
    event: string;
  } {
    const parsed = WebhookPayload.safeParse(body);
    const p = parsed.success ? parsed.data : {};
    const event = (p.eventType ?? "").slice(0, 40) || "unknown";
    this.recordWebhook(event);
    const albums = p.albums ?? (p.album ? [p.album] : []);
    const lidarrIds = albums.map((a) => a.id).filter((n): n is number => typeof n === "number");
    const mbids = albums.map((a) => a.mbId).filter((s): s is string => Boolean(s));
    const matching = (statuses: readonly MusicRequestStatus[]) => {
      const conds = [];
      if (lidarrIds.length > 0) conds.push(inArray(musicRequests.lidarrAlbumId, lidarrIds));
      if (mbids.length > 0) conds.push(inArray(musicRequests.mbidReleaseGroup, mbids));
      if (conds.length === 0) return [];
      return this.d.db
        .select()
        .from(musicRequests)
        .where(and(or(...conds), inArray(musicRequests.status, [...statuses])))
        .all();
    };
    const learnId = (r: MusicRequest) => {
      if (r.lidarrAlbumId !== null) return undefined;
      const a = albums.find((x) => x.mbId === r.mbidReleaseGroup);
      return a?.id ?? undefined;
    };

    switch (event) {
      case "Test":
        return { status: 200, body: { ok: true }, event };
      case "Grab": {
        for (const r of matching(["sent", "stalled"])) {
          this.transition(r.id, ["sent", "stalled"], {
            status: "downloading",
            lidarrAlbumId: learnId(r) ?? r.lidarrAlbumId,
          });
        }
        return { status: 200, body: { ok: true }, event };
      }
      case "DownloadFailure":
      case "ImportFailure": {
        for (const r of matching(["sent", "downloading"])) {
          this.update(r.id, {
            error:
              event === "DownloadFailure"
                ? "Lidarr reported a failed download and will try again"
                : "Lidarr could not import the download and will try again",
          });
        }
        return { status: 200, body: { ok: true }, event };
      }
      case "Download":
      case "Rename":
      case "Retag":
      case "AlbumDelete":
      case "ArtistDelete": {
        if (event === "Download") {
          for (const r of matching(IN_FLIGHT)) {
            this.transition(r.id, IN_FLIGHT, {
              status: "imported",
              lidarrAlbumId: learnId(r) ?? r.lidarrAlbumId,
              error: null,
            });
          }
        }
        const files = [
          ...(p.trackFiles ?? []),
          ...(p.trackFile ? [p.trackFile] : []),
          ...(p.renamedTrackFiles ?? []),
        ]
          .map((f) => f.path)
          .filter((s): s is string => Boolean(s));
        const entries: { path: string; kind: "file" | "folder" }[] =
          files.length > 0
            ? files.map((path) => ({ path, kind: "file" as const }))
            : p.artist?.path
              ? [{ path: p.artist.path, kind: "folder" as const }]
              : [];
        const root = this.d.config.rootFolder as string;
        const mapped = mapLidarrPaths(root, entries, this.d.config.librarySubfolder ?? "");
        for (const why of mapped.ignored) {
          this.d.logger.warn({ event, why }, "Lidarr webhook path ignored");
        }
        const lib = { id: this.libraryId };
        if (mapped.wholeLibrary || (entries.length === 0 && event !== "Rename")) {
          // Nothing to scope to: a whole-library run is the safe fallback.
          this.d.scans.start(lib, { trigger: "lidarr" });
        } else if (mapped.folders.length > 0) {
          this.d.scans.startScoped(lib, mapped.folders, { trigger: "lidarr" });
          // Files written by Lidarr may reach the bucket later (mount or sync): look again.
          if (event === "Download" || event === "Retag" || event === "Rename") {
            this.scheduleRescans(mapped.folders);
          }
        } else {
          return { status: 200, body: { ok: true, ignored: true }, event };
        }
        return { status: 202, body: { ok: true, queued: true }, event };
      }
      default:
        return { status: 200, body: { ok: true, ignored: true }, event };
    }
  }

  // --- poller ----------------------------------------------------------------------------------

  /** Requests the poller watches. */
  pollTargets(): MusicRequest[] {
    return this.d.db
      .select()
      .from(musicRequests)
      .where(inArray(musicRequests.status, ["sent", "downloading"]))
      .all();
  }

  /**
   * One poll. Returns `ran: false` (no Lidarr call) when nothing is open, and `unavailable: true`
   * when Lidarr could not be reached (the caller backs off).
   */
  async pollOnce(): Promise<{ ran: boolean; unavailable: boolean }> {
    const targets = this.pollTargets().filter((r) => !this.sending.has(r.id));
    if (targets.length === 0) return { ran: false, unavailable: false };
    const t = this.d.now();
    const staleMs = this.d.config.staleDays * DAY_MS;
    let queue: Awaited<ReturnType<LidarrClient["queue"]>>;
    try {
      queue = await this.d.client.queue();
    } catch (err) {
      this.noteReach(err);
      const unavailable = err instanceof LidarrError && err.code === "lidarr_unavailable";
      if (!unavailable) this.d.metrics.lidarr.up.set(0);
      this.d.logger.warn(
        { code: err instanceof LidarrError ? err.code : "internal" },
        "Lidarr poll failed",
      );
      return { ran: true, unavailable };
    }
    this.d.metrics.lidarr.up.set(1);
    const byAlbum = new Map(queue.map((q) => [q.albumId, q]));
    let budget = POLL_BATCH;
    let scanWanted = false;
    for (const r of targets) {
      const entry = r.lidarrAlbumId !== null ? byAlbum.get(r.lidarrAlbumId) : undefined;
      if (entry) {
        if (entry.size > 0) {
          this.progress.set(r.id, Math.min(1, Math.max(0, 1 - entry.sizeLeft / entry.size)));
        }
        if (r.status === "sent") this.transition(r.id, ["sent"], { status: "downloading" });
        continue;
      }
      this.progress.delete(r.id);
      if (budget <= 0) continue;
      budget--;
      try {
        const found = await this.d.client.findAlbum(r.mbidReleaseGroup);
        if (!found) {
          this.transition(r.id, ["sent", "downloading"], {
            status: "failed",
            error: "The album is no longer in Lidarr",
          });
          continue;
        }
        if (r.lidarrAlbumId === null) this.update(r.id, { lidarrAlbumId: found.id });
        if (!found.monitored) {
          this.transition(r.id, ["sent", "downloading"], {
            status: "failed",
            error: "The album was unmonitored in Lidarr",
          });
          continue;
        }
        if (found.trackFileCount > 0) {
          if (this.transition(r.id, ["sent", "downloading"], { status: "imported", error: null })) {
            scanWanted = true;
          }
          continue;
        }
        if (r.status === "sent") {
          const history = await this.d.client.history(found.id);
          if (history.some((h) => h.eventType === "grabbed")) {
            this.transition(r.id, ["sent"], { status: "downloading" });
            continue;
          }
        }
        if (r.status === "sent" && r.sentAt !== null && t - r.sentAt >= staleMs) {
          this.transition(r.id, ["sent"], { status: "stalled" });
        }
      } catch (err) {
        this.noteReach(err);
        if (err instanceof LidarrError && err.code === "lidarr_unavailable") {
          return { ran: true, unavailable: true };
        }
        this.d.logger.warn(
          { requestId: r.id, code: err instanceof LidarrError ? err.code : "internal" },
          "Lidarr poll: album check failed",
        );
      }
    }
    if (scanWanted) this.d.scans.start({ id: this.libraryId }, { trigger: "lidarr" });
    return { ran: true, unavailable: false };
  }

  // --- admin status ---------------------------------------------------------------------------

  async adminStatus() {
    const c = this.d.config;
    const out = {
      configured: true,
      reachable: false,
      version: null as string | null,
      rootFolderOk: false,
      qualityProfile: { name: c.qualityProfile ?? null, ok: false },
      metadataProfile: { name: c.metadataProfile ?? null, ok: false },
      error: null as string | null,
      lastWebhook: this.lastWebhook(),
      webhookEnabled: this.webhookEnabled,
      openRequests: 0,
      pendingApproval: 0,
    };
    const counts = this.d.db
      .select({ status: musicRequests.status, n: sql<number>`count(*)` })
      .from(musicRequests)
      .groupBy(musicRequests.status)
      .all();
    for (const row of counts) {
      if ((OPEN_REQUEST_STATUSES as readonly string[]).includes(row.status)) {
        out.openRequests += row.n;
      }
      if (row.status === "pending_approval") out.pendingApproval = row.n;
    }
    try {
      out.version = (await this.d.client.status()).version;
      out.reachable = true;
      this.d.metrics.lidarr.up.set(1);
      const roots = await this.d.client.rootFolders();
      const want = (c.rootFolder ?? "").replace(/\/+$/, "");
      out.rootFolderOk = roots.some((f) => f.path.replace(/\/+$/, "") === want && f.accessible);
      const [q, m] = await Promise.all([
        this.d.client.qualityProfiles(),
        this.d.client.metadataProfiles(),
      ]);
      out.qualityProfile = {
        name: c.qualityProfile ?? q[0]?.name ?? null,
        ok: c.qualityProfile ? q.some((p) => p.name === c.qualityProfile) : q.length > 0,
      };
      out.metadataProfile = {
        name: c.metadataProfile ?? m[0]?.name ?? null,
        ok: c.metadataProfile ? m.some((p) => p.name === c.metadataProfile) : m.length > 0,
      };
    } catch (err) {
      this.noteReach(err);
      out.error = err instanceof LidarrError ? err.code : "internal";
    }
    return out;
  }

  requestStats(): { status: string; n: number }[] {
    return this.d.db
      .select({ status: musicRequests.status, n: sql<number>`count(*)` })
      .from(musicRequests)
      .groupBy(musicRequests.status)
      .all();
  }

  /** Startup check: the Lidarr library must exist, be a music library, and live on S3. */
  static libraryProblem(db: Db, libraryId: string): string | null {
    const lib = db.select().from(libraries).where(eq(libraries.id, libraryId)).get();
    if (!lib) return `SB_LIDARR_LIBRARY_ID: no library with id "${libraryId}"`;
    if (lib.kind !== "music") return `SB_LIDARR_LIBRARY_ID: "${lib.name}" is not a music library`;
    if (lib.storageType !== "s3") return `SB_LIDARR_LIBRARY_ID: "${lib.name}" is not on S3`;
    return null;
  }
}
