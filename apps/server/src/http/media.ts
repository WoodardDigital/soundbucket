import type { FastifyRequest } from "fastify";
import { requireUser } from "../auth/authorize.js";
import type { LibrariesService } from "../auth/libraries.js";
import type { Config } from "../config.js";
import type { DriveLimiter } from "../drive/limiter.js";
import type { ItemsService } from "../items/service.js";
import type { Metrics } from "../metrics.js";
import type { HomeService } from "../music/home.js";
import type { LikesService } from "../music/likes.js";
import type { PlaylistService } from "../music/playlists.js";
import type { PlaysService } from "../music/plays.js";
import type { RadioService } from "../music/radio.js";
import type { MusicScope, MusicService } from "../music/service.js";
import type { DownloadLimiter } from "../playback/limiter.js";
import type { PodcastsApi } from "../podcasts/index.js";
import type { PodcastScope } from "../podcasts/query.js";
import type { ProgressService } from "../progress/service.js";
import type { ScanService } from "../scan/service.js";
import type { SermonsService } from "../sermons/service.js";
import type { SharesApi } from "../shares/service.js";
import type { LibraryRef, StoreRegistry } from "../storage/registry.js";
import type { MaybeCapable, PresignCapable, Storage } from "../storage/storage.js";
import type { UsageService } from "../usage/service.js";
import type { HttpContext } from "./context.js";
import { HttpError, notFound } from "./errors.js";
import type { HttpApp } from "./session.js";

/** Phase 2 services the media routes need. */
export interface MediaHttpDeps {
  items: ItemsService;
  /** Sermons: their own list, detail and played toggle over the same item rows. */
  sermons: SermonsService;
  progress: ProgressService;
  /** Phase 3: music browse, playlists and play history. */
  music: MusicService;
  playlists: PlaylistService;
  plays: PlaysService;
  /** Phase 8: likes, music home rows and radio. */
  likes: LikesService;
  home: HomeService;
  radio: RadioService;
  scans: ScanService;
  /** Snippet sharing. Absent in bare test servers; the share routes are then not registered. */
  shares?: SharesApi;
  /** Phase 4: podcasts. Absent in bare test servers; the podcast routes are then not registered. */
  podcasts?: PodcastsApi;
  /** One store for every library (tests, single bucket). Give this or `registry`. */
  store?: MediaStore;
  /** Phase 5: the store of each library's bucket. Wins over `store`. */
  registry?: StoreRegistry<MediaStore>;
  limiter: DownloadLimiter;
  /** Per-user bandwidth meters. Absent in bare test servers: nothing is counted then. */
  usage?: UsageService;
  /** Phase 6: per-listener stream cap of proxied (Drive) playback; absent = `limiter`. */
  driveLimiter?: DriveLimiter;
  config: Pick<Config, "artDir" | "stream">;
  metrics: Pick<Metrics, "streamUrlsIssued" | "downloadsActive" | "downloadBytes">;
  now: () => number;
}

/**
 * The music libraries the caller can reach (optionally narrowed to one `library`, else `404`) and
 * their download grants. Every music query takes this scope, so scoping happens in the query.
 */
export function musicScope(
  app: HttpApp,
  h: HttpContext,
  req: FastifyRequest,
  library?: string,
): MusicScope {
  const { user } = requireUser(req);
  void app;
  return musicScopeFor(h.svc.libraries, user.id, library);
}

/** `musicScope` for a user id (the MCP tools have no request to read the user from). */
export function musicScopeFor(
  libraries: Pick<LibrariesService, "listVisible">,
  userId: string,
  library?: string,
): MusicScope {
  const acc = libraries.listVisible(userId).filter((a) => a.library.kind === "music");
  let ids = acc.map((a) => a.library.id);
  if (library !== undefined) {
    if (!ids.includes(library)) throw notFound("library");
    ids = [library];
  }
  const dl = new Map(acc.map((a) => [a.library.id, a.canDownload]));
  return { libraryIds: ids, canDownload: (id) => dl.get(id) ?? false };
}

/**
 * The podcast libraries the caller can reach (optionally narrowed to one `library`, else `404`)
 * with the caller's role and download grant in each. Every podcast query takes this scope.
 */
export function podcastScope(h: HttpContext, req: FastifyRequest, library?: string): PodcastScope {
  const { user } = requireUser(req);
  return podcastScopeFor(h.svc.libraries, user.id, library);
}

/** `podcastScope` for a user id. */
export function podcastScopeFor(
  libraries: Pick<LibrariesService, "listVisible">,
  userId: string,
  library?: string,
): PodcastScope {
  const acc = libraries.listVisible(userId).filter((a) => a.library.kind === "podcast");
  let ids = acc.map((a) => a.library.id);
  if (library !== undefined) {
    if (!ids.includes(library)) throw notFound("library");
    ids = [library];
  }
  return {
    libraryIds: ids,
    grants: new Map(acc.map((a) => [a.library.id, { role: a.role, canDownload: a.canDownload }])),
  };
}

/**
 * Ids of the libraries the caller listens to: those they can reach (all of them for an active server
 * admin) minus the ones they hid for their own account.
 */
export const accessibleIds = (app: HttpApp, req: FastifyRequest): string[] =>
  app.authorizer.visibleLibraryIds(requireUser(req).user.id);

/**
 * The object operations the media routes use. A store with `directUrl` presigns; one without (Drive)
 * is proxied through the server and may refuse early with `assertPlayable`.
 */
export type MediaStore = Pick<Storage, "getObject"> &
  MaybeCapable &
  Partial<PresignCapable> & { assertPlayable?(): void };

/** The store holding a library's objects: `registry.forLibrary(lib)`, or the single `store`. */
export function storeFor(m: MediaHttpDeps, lib: LibraryRef): MediaStore {
  if (m.registry) return m.registry.forLibrary(lib);
  if (m.store) return m.store;
  throw new Error("media routes need a store or a registry");
}

/** `storeFor` by library id (looks the row up; an unknown id means the media bucket). */
export function storeForLibraryId(h: HttpContext, m: MediaHttpDeps, libraryId: string): MediaStore {
  const lib = h.svc.libraries.get(libraryId);
  return storeFor(m, {
    id: libraryId,
    bucket: lib?.bucket ?? null,
    storageType: lib?.storageType ?? "s3",
  });
}

/**
 * DRIVE-PODCASTS-SPEC: copies in a Drive podcast library are written into the owner's own Google Drive
 * with the owner's connection, so only the owner can ask for writes there (keeping episodes, pins,
 * retention, clearing and deleting copies). Granted users follow and play, as on any Drive library.
 */
export function requireDriveOwnerForWrites(
  h: HttpContext,
  user: { id: string },
  libraryId: string,
): void {
  if (!isDriveOwnerOrBucket(h, user, libraryId)) {
    throw new HttpError(
      403,
      "drive_owner_only",
      "Only the owner of this Google Drive library can change which episodes are saved there.",
    );
  }
}

/** False for a Drive library the user does not own (writes there use the owner's connection). */
export function isDriveOwnerOrBucket(
  h: HttpContext,
  user: { id: string },
  libraryId: string,
): boolean {
  const lib = h.svc.libraries.get(libraryId);
  return !(lib?.storageType === "gdrive" && lib.ownerUserId !== user.id);
}

/**
 * A grantee is told only that the library is unavailable (the owner has to reconnect); the owner and
 * admins get the actionable `drive_needs_reconnect`. Everything else passes through.
 */
export function forViewer(
  err: unknown,
  h: HttpContext,
  user: { id: string; isAdmin: boolean },
  libraryId: string,
): unknown {
  if (err instanceof HttpError && err.code === "drive_needs_reconnect") {
    const lib = h.svc.libraries.get(libraryId);
    if (lib && lib.ownerUserId !== user.id && !user.isAdmin) {
      return new HttpError(
        503,
        "library_unavailable",
        "This library is unavailable right now; its owner needs to reconnect Google Drive.",
        { "retry-after": "60" },
      );
    }
  }
  return err;
}
