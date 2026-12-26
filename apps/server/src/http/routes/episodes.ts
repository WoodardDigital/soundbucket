import { EpisodePinPut } from "@soundbucket/api";
import { z } from "zod";
import { requireUser } from "../../auth/authorize.js";
import type { PodcastsApi } from "../../podcasts/index.js";
import { chooseStream, serveEnclosureProxy, serveLocalFile } from "../../podcasts/playback.js";
import { drivePodcastStoreFor } from "../../podcasts/store.js";
import type { UsageService } from "../../usage/service.js";
import type { HttpContext } from "../context.js";
import { serveDownload } from "../download.js";
import { forbidden, HttpError, notFound, parse } from "../errors.js";
import { type MediaHttpDeps, podcastScope, requireDriveOwnerForWrites } from "../media.js";
import type { HttpApp } from "../session.js";

const idParam = z.string().min(1).max(100);
const flag = z
  .enum(["0", "1", "true", "false"])
  .optional()
  .transform((v) => v === "1" || v === "true");
const latestQuery = z.object({
  followed: flag,
  unplayed: flag,
  sort: z.enum(["newest", "oldest"]).default("newest"),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});
const fetchQuery = z.object({ dl: flag, bg: flag, audio: flag });

const isMissingObject = (err: unknown): boolean => {
  const e = err as { name?: string; $metadata?: { httpStatusCode?: number } } | null;
  return e?.name === "NoSuchKey" || e?.name === "NotFound" || e?.$metadata?.httpStatusCode === 404;
};

/** A Drive copy that is gone (404 from the Drive reader): re-queue it and use the enclosure. */
const isMissingDriveCopy = (err: unknown): boolean =>
  err instanceof HttpError && err.status === 404 && err.code === "not_found";

/** The owner's Drive connection broke under us: play the publisher's enclosure instead. */
const isDriveUnavailable = (err: unknown): boolean =>
  err instanceof HttpError &&
  (err.code === "drive_needs_reconnect" || err.code === "library_unavailable");

/** Episodes: lists, detail, pin, stream source, the enclosure proxy and the audio cache. */
export function episodeRoutes(
  app: HttpApp,
  h: HttpContext,
  m: MediaHttpDeps & { podcasts: PodcastsApi },
): void {
  const p = m.podcasts;
  const q = p.queries;

  app.get("/api/episodes", async (req) => {
    const { user } = requireUser(req);
    const query = parse(latestQuery, req.query);
    return q.latestEpisodes(user.id, podcastScope(h, req), {
      followed: query.followed,
      unplayed: query.unplayed,
      sort: query.sort,
      limit: query.limit,
      offset: query.offset,
    });
  });

  app.get<{ Params: { id: string } }>("/api/episodes/:id", async (req) => {
    const { user } = requireUser(req);
    const id = parse(idParam, req.params.id);
    const ep = q.getEpisode(user.id, podcastScope(h, req), id);
    if (!ep) throw notFound("episode");
    return ep;
  });

  app.put<{ Params: { id: string } }>("/api/episodes/:id/pin", async (req) => {
    const { user, session } = requireUser(req);
    const id = parse(idParam, req.params.id);
    const body = parse(EpisodePinPut, req.body);
    const scope = podcastScope(h, req);
    const row = q.playbackRow(scope.libraryIds, id);
    if (!row) throw notFound("episode");
    app.authorizer.requireLibraryRole(req, row.libraryId, "library_admin");
    requireDriveOwnerForWrites(h, user, row.libraryId);
    p.service.requireEnabled();
    const r = h.svc.rateLimiters.feedWrite.hit(session.id);
    if (!r.allowed) h.refuse(req, "feed_write", r.retryAfterSec);
    const done = p.service.setPinned(id, body.pinned);
    h.audit(req, {
      action: "episode.pin",
      details: {
        libraryId: done.libraryId,
        podcastId: done.podcastId,
        episodeId: id,
        pinned: body.pinned,
        host: done.host,
      },
    });
    return q.getEpisode(user.id, scope, id);
  });

  /**
   * A YouTube episode's "enclosure" is a YouTube page: until its copy exists there is nothing to play,
   * and the page must never be fetched or proxied. The error says whether it is still coming.
   */
  const requireCopyIfYoutube = (row: {
    youtube: boolean;
    copy: unknown;
    preserveState: string;
    preserveError: string | null;
  }) => {
    if (!row.youtube || row.copy) return;
    const state =
      row.preserveState === "failed"
        ? "failed"
        : row.preserveState === "none"
          ? "not_downloaded"
          : "downloading";
    const message = {
      failed: "This YouTube episode couldn't be downloaded.",
      not_downloaded: "This YouTube episode isn't downloaded yet. Keep it (pin) to download it.",
      downloading: "This YouTube episode is still downloading.",
    }[state];
    throw new HttpError(
      409,
      "youtube_not_ready",
      message,
      {},
      {
        state,
        reason: state === "failed" ? row.preserveError : null,
      },
    );
  };

  // Source choice only: a local computation, no bucket request.
  app.get<{ Params: { id: string } }>("/api/episodes/:id/stream", async (req) => {
    requireUser(req);
    const id = parse(idParam, req.params.id);
    const row = q.playbackRow(podcastScope(h, req).libraryIds, id);
    if (!row) throw notFound("episode");
    app.authorizer.requireLibraryRole(req, row.libraryId, "listener");
    requireCopyIfYoutube(row);
    return chooseStream(p.env, row, m.config.stream.urlTtlSeconds);
  });

  // The enclosure proxy (DESIGN §2.10). Playback needs the listener role only; downloads need
  // `can_download` and the phase 2 caps.
  app.get<{ Params: { id: string } }>("/api/episodes/:id/fetch", async (req, reply) => {
    const { user } = requireUser(req);
    const id = parse(idParam, req.params.id);
    const query = parse(fetchQuery, req.query);
    const scope = podcastScope(h, req);
    const row = q.playbackRow(scope.libraryIds, id);
    if (!row) throw notFound("episode");
    app.authorizer.requireLibraryRole(req, row.libraryId, "listener");
    requireCopyIfYoutube(row);
    const download = query.dl || query.bg || query.audio;
    const background = query.bg;
    if (download && !scope.grants.get(row.libraryId)?.canDownload) {
      throw forbidden("downloads are not allowed on this library", "download_forbidden");
    }
    const tooMany = () =>
      new HttpError(429, "too_many_downloads", "too many downloads in progress", {
        "retry-after": "5",
      });
    const logFields = { episode: id };

    // A preserved copy is served through the shared download path (ETag IfMatch, Range, If-Range).
    const asDownload = (copy: NonNullable<typeof row.copy>) => ({
      libraryId: row.libraryId,
      key: copy.key,
      size: copy.size,
      etag: copy.etag,
      mime: copy.mime,
    });
    // A copy in a Drive podcast library is read through the Drive store (block cache, Range). While
    // the owner's connection is unusable it is skipped: the publisher's enclosure plays instead.
    const drive = row.copy ? drivePodcastStoreFor(p.env, row.libraryId) : null;
    const copy = drive && !drive.canStream() ? null : row.copy;
    /** Missing copy: re-queue and fall back. Drive unavailable: fall back. Else rethrow. */
    const fallBack = (err: unknown): void => {
      if (drive) {
        if (isDriveUnavailable(err)) return;
        if (isMissingDriveCopy(err)) {
          p.preserve.markMissing(id);
          return;
        }
      }
      if (!isMissingObject(err)) throw err;
      p.preserve.markMissing(id);
    };
    const audioOnlyCopy = copy?.mime.startsWith("audio/") ? copy : null;

    if (query.audio) {
      if (row.mediaKind !== "video") {
        throw new HttpError(400, "invalid_request", "audio=1 only applies to video episodes");
      }
      if (audioOnlyCopy) {
        try {
          return await serveDownload(app, h, m, req, reply, asDownload(audioOnlyCopy), logFields, {
            source: "download",
          });
        } catch (err) {
          fallBack(err);
        }
      }
      const state = await p.cache.state({ id, enclosureUrl: row.enclosureUrl });
      if (state.state !== "ready") {
        throw new HttpError(409, "audio_not_ready", "the audio-only file is not ready");
      }
      const release = m.limiter.acquire(user.id, background);
      if (!release) throw tooMany();
      await p.cache.touch(state.path);
      return serveLocalFile(
        req,
        reply,
        {
          path: state.path,
          size: state.size,
          etag: state.etag,
          mime: state.ext === "m4a" ? "audio/mp4" : "audio/mpeg",
          name: `${row.title.slice(0, 80)}.${state.ext}`,
        },
        {
          attachment: true,
          release,
          meter: m.usage
            ? () => (m.usage as UsageService).meter(reply, user.id, "download")
            : undefined,
        },
      );
    }

    if (copy) {
      try {
        return await serveDownload(
          app,
          h,
          m,
          req,
          reply,
          asDownload(copy),
          logFields,
          download
            ? { source: "download" }
            : {
                requireDownload: false,
                inline: true,
                limiter: p.playbackLimiter,
                source: "podcast_proxy",
              },
        );
      } catch (err) {
        // The object vanished from the bucket: fall back to the enclosure and re-queue.
        fallBack(err);
      }
    }

    if (!p.env.cfg.enabled) {
      throw new HttpError(503, "podcasts_disabled", "podcasts are disabled on this server");
    }
    const release = download
      ? m.limiter.acquire(user.id, background)
      : p.playbackLimiter.acquire(user.id, false);
    if (!release) throw tooMany();
    return serveEnclosureProxy({ fetch: p.fetch, logger: h.logger }, req, reply, row, {
      purpose: download ? "download" : "play",
      release,
      meter: m.usage
        ? () =>
            (m.usage as UsageService).meter(reply, user.id, download ? "download" : "podcast_proxy")
        : undefined,
    });
  });

  // --- the audio cache for stream-mode video episodes ---------------------------------------

  const audioContext = (req: Parameters<typeof requireUser>[0], id: string) => {
    const scope = podcastScope(h, req);
    const row = q.playbackRow(scope.libraryIds, id);
    if (!row) throw notFound("episode");
    app.authorizer.requireLibraryRole(req, row.libraryId, "listener");
    if (!scope.grants.get(row.libraryId)?.canDownload) {
      throw forbidden("downloads are not allowed on this library", "download_forbidden");
    }
    requireCopyIfYoutube(row);
    return row;
  };
  const failed = (reason: string) =>
    new HttpError(
      422,
      "audio_extract_failed",
      `audio could not be prepared: ${reason}`,
      {},
      {
        reason,
      },
    );

  app.post<{ Params: { id: string } }>("/api/episodes/:id/audio", async (req, reply) => {
    const { user } = requireUser(req);
    const id = parse(idParam, req.params.id);
    const row = audioContext(req, id);
    if (!p.env.cfg.enabled) {
      throw new HttpError(503, "podcasts_disabled", "podcasts are disabled on this server");
    }
    if (row.mediaKind !== "video") throw failed("not_video");
    if (row.copy?.mime.startsWith("audio/")) {
      return reply.code(200).send({ state: "ready", size: row.copy.size });
    }
    const ep = { id, enclosureUrl: row.enclosureUrl };
    const state = await p.cache.state(ep);
    if (state.state === "ready") return reply.code(200).send({ state: "ready", size: state.size });
    if (state.state === "preparing") {
      return reply.code(202).send({ state: "preparing", bytesDone: state.bytesDone });
    }
    const reason = p.cache.failure(ep);
    if (reason) throw failed(reason);
    // Only a request that would start a new download+build counts against the per-user limit (a new
    // session does not reset it).
    const r = h.svc.rateLimiters.audioBuild.hit(user.id);
    if (!r.allowed) h.refuse(req, "audio_build", r.retryAfterSec);
    p.cache.prepare(ep);
    return reply.code(202).send({ state: "preparing", bytesDone: 0 });
  });

  app.get<{ Params: { id: string } }>("/api/episodes/:id/audio", async (req) => {
    const id = parse(idParam, req.params.id);
    const row = audioContext(req, id);
    if (row.mediaKind !== "video") throw failed("not_video");
    if (row.copy?.mime.startsWith("audio/")) return { state: "ready", size: row.copy.size };
    const ep = { id, enclosureUrl: row.enclosureUrl };
    const state = await p.cache.state(ep);
    if (state.state === "ready") return { state: "ready", size: state.size };
    if (state.state === "preparing") return { state: "preparing", bytesDone: state.bytesDone };
    const reason = p.cache.failure(ep);
    if (reason) throw failed(reason);
    return { state: "none" };
  });
}
