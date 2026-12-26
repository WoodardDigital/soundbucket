import type { FastifyRequest } from "fastify";
import { z } from "zod";
import type { PodcastsApi } from "../../podcasts/index.js";
import type { Worker } from "../../youtube/workers.js";
import { WORKER_PROTOCOL } from "../../youtube/workers.js";
import { trustedPeerMatcher } from "../client-ip.js";
import type { HttpContext } from "../context.js";
import { HttpError, parse, unauthorized } from "../errors.js";
import type { MediaHttpDeps } from "../media.js";
import type { HttpApp } from "../session.js";

const idParam = z.string().min(1).max(64);
const leaseId = z.string().min(1).max(64);
const hello = z.object({
  version: z.string().min(1).max(40),
  ytdlpVersion: z.string().max(40).optional(),
  platform: z.string().max(60).optional(),
});
const claimBody = z.object({
  kinds: z
    .array(z.enum(["audio", "list"]))
    .min(1)
    .max(2)
    .optional(),
});
const heartbeatBody = z.object({
  leaseId,
  progress: z.object({ bytes: z.number().int().min(0).optional() }).optional(),
});
const completeBody = z.object({
  leaseId,
  sha256: z
    .string()
    .regex(/^[0-9a-fA-F]{64}$/)
    .optional(),
  size: z.number().int().min(0).optional(),
  container: z.string().max(20).optional(),
  durationMs: z.number().min(0).optional(),
  /** Exact upload time (epoch ms) from the video's metadata. */
  uploadedAt: z.number().optional(),
  /** `list` jobs: the raw yt-dlp output; the server parses it. */
  stdout: z
    .string()
    .max(2 * 1024 * 1024)
    .optional(),
});
const failBody = z.object({
  leaseId,
  code: z.string().min(1).max(40),
  retryable: z.boolean(),
  detail: z.string().max(200).optional(),
});
const offsetQuery = z.object({ offset: z.coerce.number().int().min(0) });

const workers = new WeakMap<FastifyRequest, Worker>();

/**
 * The remote fetch worker routes (YOUTUBE-ADSKIP-SPEC 10.2). Everything here authenticates with a
 * worker bearer token (never a cookie, never a session, no CSRF) and answers only about the job the
 * caller holds. All JSON, `Cache-Control: no-store` (set for every `/api/` response).
 */
export function workerRoutes(
  app: HttpApp,
  h: HttpContext,
  m: MediaHttpDeps & { podcasts: PodcastsApi },
): void {
  const yt = m.podcasts.youtube;
  const ws = yt.workers;

  void app.register(async (inst) => {
    inst.addContentTypeParser("application/octet-stream", (_req, payload, done) => {
      done(null, payload);
    });

    // Every route registered in this plugin is marked as a worker route: the session hook only skips
    // `/api/worker/*` routes carrying this marker (and answers 401 to any other route under the prefix).
    inst.addHook("onRoute", (route) => {
      route.config = { ...(route.config as object | undefined), worker: true };
    });

    // Optional network allow-list, checked before any token work: a client outside it gets 403.
    const allowIps = yt.workerAllowIps();
    const ipAllowed = allowIps.length > 0 ? trustedPeerMatcher(allowIps) : null;

    inst.addHook("onRequest", async (req) => {
      const fails = h.svc.rateLimiters.workerAuthFail;
      const ip = h.clientIp(req);
      if (ipAllowed && !ipAllowed(ip)) {
        throw new HttpError(
          403,
          "worker_ip_not_allowed",
          "This address may not use the worker API.",
        );
      }
      const failKey = h.rateKey(req);
      const gate = fails.check(failKey);
      if (!gate.allowed) h.refuse(req, "worker_auth", gate.retryAfterSec);
      const r = ws.authenticate(req.headers.authorization);
      if (!r.ok) {
        fails.hit(failKey);
        throw r.reason === "revoked"
          ? new HttpError(401, "worker_revoked", "This worker token has been revoked.")
          : unauthorized("a valid worker token is required");
      }
      const lim = ws.rateLimit(r.worker.id);
      if (!lim.allowed) h.refuse(req, "worker_rpm", lim.retryAfterSec);
      const proto = Number(req.headers["x-sb-worker-version"]);
      if (!Number.isInteger(proto) || proto < WORKER_PROTOCOL) {
        throw new HttpError(
          426,
          "worker_upgrade_required",
          "This worker is too old for this server; update it.",
          { upgrade: "soundbucket-fetch-worker" },
        );
      }
      workers.set(req, r.worker);
    });

    const who = (req: FastifyRequest): Worker => {
      const w = workers.get(req);
      if (!w) throw unauthorized();
      return w;
    };
    const seen = (req: FastifyRequest, info?: { version?: string; ytdlpVersion?: string }) => {
      const w = who(req);
      if (ws.touch(w, info)) {
        h.audit(req, {
          action: "youtube.worker_first_seen",
          actorUserId: null,
          details: { workerId: w.id },
        });
      }
    };

    inst.post("/api/worker/v1/hello", async (req) => {
      const body = parse(hello, req.body);
      seen(req, { version: body.version, ytdlpVersion: body.ytdlpVersion });
      const w = who(req);
      return {
        protocol: WORKER_PROTOCOL,
        workerId: w.id,
        label: w.label,
        enabled: yt.isEnabled() && yt.settings().backend === "ytdlp_remote",
        limits: ws.limits(),
      };
    });

    inst.post("/api/worker/v1/jobs/claim", async (req, reply) => {
      seen(req);
      const body = parse(claimBody, req.body);
      const ac = new AbortController();
      req.raw.once("close", () => ac.abort());
      const r = await ws.claim(
        who(req),
        body.kinds ?? ["audio", "list"],
        ws.limits().claimWaitSeconds * 1000,
        ac.signal,
      );
      if (r.kind === "job") return reply.send(r.job);
      if (r.retryAfterSec !== null) reply.header("retry-after", String(r.retryAfterSec));
      return reply.code(204).send();
    });

    inst.post<{ Params: { id: string } }>("/api/worker/v1/jobs/:id/heartbeat", async (req) => {
      seen(req);
      const body = parse(heartbeatBody, req.body);
      return ws.heartbeat(who(req), parse(idParam, req.params.id), body.leaseId);
    });

    inst.get<{ Params: { id: string } }>("/api/worker/v1/jobs/:id/upload", async (req) => {
      seen(req);
      const lease = req.headers["x-lease-id"];
      return ws.uploadStatus(
        who(req),
        parse(idParam, req.params.id),
        typeof lease === "string" ? lease : undefined,
      );
    });

    inst.put<{ Params: { id: string } }>(
      "/api/worker/v1/jobs/:id/upload",
      {
        bodyLimit: ws.limits().chunkBytes,
        // `bodyLimit` only guards a declared Content-Length: an unsized body is refused before the
        // stream is handed on, and the connection closes so nothing keeps streaming.
        preParsing: async (req, reply, payload) => {
          const len = req.headers["content-length"];
          if (typeof len === "string" && /^\d+$/.test(len)) return payload;
          reply.raw.once("finish", () => req.raw.destroy());
          throw new HttpError(400, "bad_chunk_size", "A chunk needs a Content-Length header.", {
            connection: "close",
          });
        },
      },
      async (req) => {
        seen(req);
        const q = parse(offsetQuery, req.query);
        const body = req.body as { pipe?: unknown } | undefined;
        if (!body || typeof body.pipe !== "function") {
          throw new HttpError(
            415,
            "unsupported_media_type",
            "send the chunk as application/octet-stream",
          );
        }
        const lease = req.headers["x-lease-id"];
        const ac = new AbortController();
        req.raw.once("close", () => {
          if (!req.raw.complete) ac.abort();
        });
        return ws.putChunk({
          worker: who(req),
          jobId: parse(idParam, req.params.id),
          leaseId: typeof lease === "string" ? lease : undefined,
          offset: q.offset,
          contentLength: Number(req.headers["content-length"]),
          body: req.body as NodeJS.ReadableStream as never,
          signal: ac.signal,
        });
      },
    );

    inst.post<{ Params: { id: string } }>(
      "/api/worker/v1/jobs/:id/complete",
      // A listing may be up to 2 MiB of text (the schema's cap), more once JSON-escaped: the default
      // 1 MiB body limit would refuse a legitimate one before the schema is ever applied.
      { bodyLimit: 5 * 1024 * 1024 },
      async (req) => {
        seen(req);
        const body = parse(completeBody, req.body);
        return ws.complete(who(req), parse(idParam, req.params.id), body);
      },
    );

    inst.post<{ Params: { id: string } }>("/api/worker/v1/jobs/:id/fail", async (req) => {
      seen(req);
      const body = parse(failBody, req.body);
      return ws.fail(who(req), parse(idParam, req.params.id), body);
    });
  });
}
