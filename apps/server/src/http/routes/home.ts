import { randomBytes } from "node:crypto";
import {
  type AlbumSummary,
  type EpisodeSummary,
  type HomeCard,
  type HomeLayout,
  HomeLayoutPut,
  HomePinRequest,
  type HomeResolvedRow,
  type HomeRow,
  type ItemSummary,
  type Pin,
  ROW_DEFAULT_LIMIT,
  ROW_DEFAULT_TITLE,
  type SermonHomeCard,
  VIEW_TITLE,
} from "@soundbucket/api";
import type { FastifyRequest } from "fastify";
import { requireUser } from "../../auth/authorize.js";
import type { Db } from "../../db/client.js";
import { addPin, createHomeLayoutStore, removePin } from "../../home/layout.js";
import type { HttpContext } from "../context.js";
import { HttpError, parse } from "../errors.js";
import { accessibleIds, type MediaHttpDeps, musicScope, podcastScope } from "../media.js";
import type { HttpApp } from "../session.js";

/** `400 invalid_layout`, naming the first problem. */
function invalidLayout<T>(
  schema: { safeParse(v: unknown): { success: boolean; data?: T; error?: unknown } },
  body: unknown,
): T {
  const res = schema.safeParse(body ?? {});
  if (res.success) return res.data as T;
  const issue = (res.error as { issues?: { path: PropertyKey[]; message: string }[] })?.issues?.[0];
  const where = issue?.path.length ? `${issue.path.join(".")}: ` : "";
  throw new HttpError(400, "invalid_layout", `${where}${issue?.message ?? "invalid layout"}`);
}

type Anyish = Record<string, unknown>;

const names = (xs: { name: string }[]) => xs.map((x) => x.name).join(", ");
const nonEmpty = (s: string | null | undefined) => (s ? s : undefined);

/** Existing cards plus the unified fields (`type`, `subtitle`, `coverId`, `progress.position/duration`). */
function itemCard(item: ItemSummary | EpisodeSummary | AlbumSummary | SermonHomeCard): HomeCard {
  const base = item as unknown as Anyish;
  if (item.kind === "sermon") {
    const p = item.progress;
    return {
      ...base,
      type: "sermon",
      id: item.id,
      title: item.title,
      ...(item.preacher ? { subtitle: item.preacher.name } : {}),
      coverHash: item.coverHash ?? null,
      coverId: item.coverHash ? item.id : null,
      progress: p ? { ...p, position: p.positionMs, duration: p.durationMs } : null,
    } as HomeCard;
  }
  const subtitle =
    item.kind === "book"
      ? (nonEmpty(names(item.authors)) ?? nonEmpty(item.subtitle))
      : item.kind === "episode"
        ? nonEmpty(item.podcastTitle)
        : nonEmpty(item.albumArtist.name);
  const prog = "progress" in item ? item.progress : null;
  const card = {
    ...base,
    type: item.kind,
    id: item.id,
    title: item.title,
    coverHash: item.coverHash,
    coverId: item.coverHash ? (item.kind === "episode" ? item.podcastId : item.id) : null,
    ...("progress" in item
      ? {
          progress: prog ? { ...prog, position: prog.positionMs, duration: prog.durationMs } : null,
        }
      : {}),
  } as Anyish;
  // A book's own `subtitle` (a string or null) is replaced by the card subtitle, which may be absent.
  if (subtitle) card.subtitle = subtitle;
  else delete card.subtitle;
  return card as HomeCard;
}

const pinKeyOf = (p: Pin) =>
  p.type === "liked" || p.type === "view" ? p.type : `${p.type}:${p.id}`;

/** Home for one member: the legacy fields (unchanged) plus the resolved `rows`. */
function buildHome(
  app: HttpApp,
  h: HttpContext,
  m: MediaHttpDeps,
  req: FastifyRequest,
  layout: HomeLayout,
) {
  const { user } = requireUser(req);
  const ids = accessibleIds(app, req);
  const scope = musicScope(app, h, req);
  const pscope = podcastScope(h, req);
  const visible = layout.rows.filter((r) => !r.hidden);
  const lim = (r: HomeRow) => r.limit ?? (r.kind === "pinned" ? 0 : ROW_DEFAULT_LIMIT[r.kind]);
  const need = (...kinds: HomeRow["kind"][]) =>
    visible.filter((r) => kinds.includes(r.kind)).reduce((n, r) => Math.max(n, lim(r)), 0);

  const base = m.items.home(user.id, ids, {
    continueListening: Math.max(12, need("continue", "continue_books")),
    recentlyAdded: Math.max(20, need("recently_added")),
  });
  const recentAll = [
    ...base.recentlyAdded,
    ...m.music.recentAlbums(scope, Math.max(20, need("recently_added"))),
  ].sort((a, b) => b.addedAt - a.addedAt);
  // Phase 4: Continue listening mixes books and episodes by recency (never albums); new episodes
  // of followed shows are a separate list. Both stay empty without podcast libraries.
  const pod = m.podcasts?.queries.home(user.id, pscope, {
    continueListening: Math.max(12, need("continue", "continue_podcasts")),
    newEpisodes: Math.max(12, need("new_episodes")),
  });
  // Sermons in progress sit in Continue Listening under their own kind; Books rows never show them.
  const sermons: SermonHomeCard[] = m.sermons
    .list(user.id, {
      libraryIds: m.sermons.sermonLibraries(ids),
      status: "inprogress",
      sort: "recent",
      limit: Math.max(12, need("continue")),
      offset: 0,
    })
    .items.map((s) => ({ ...s, kind: "sermon" as const }));
  const continueAll: (ItemSummary | EpisodeSummary | SermonHomeCard)[] = [
    ...base.continueListening,
    ...(pod?.continueListening ?? []),
    ...sermons,
  ].sort((a, b) => (b.progress?.updatedAt ?? 0) - (a.progress?.updatedAt ?? 0));

  // One shortcuts query serves the rows and the legacy field (it groups the member's play history).
  const shortcutTiles = m.plays.shortcuts(user.id, scope, ids, Math.max(4, need("shortcuts")));

  const rows: HomeResolvedRow[] = visible.map((row) => {
    const n = lim(row);
    const title = row.title ?? ROW_DEFAULT_TITLE[row.kind];
    let items: HomeCard[] = [];
    switch (row.kind) {
      case "shortcuts":
        items = shortcutTiles.slice(0, n).map((t) => ({
          type: t.kind,
          kind: t.kind,
          id: t.kind === "liked" ? null : t.id,
          title: t.title,
          coverHash: t.coverHash,
          coverAlbumId: t.coverAlbumId ?? null,
          coverId: t.coverHash ? (t.coverAlbumId ?? t.id) : null,
        })) as HomeCard[];
        break;
      case "continue":
        items = continueAll.slice(0, n).map(itemCard);
        break;
      case "continue_books":
        items = base.continueListening.slice(0, n).map(itemCard);
        break;
      case "continue_podcasts":
        items = (pod?.continueListening ?? []).slice(0, n).map(itemCard);
        break;
      case "new_episodes":
        items = (pod?.newEpisodes ?? []).slice(0, n).map(itemCard);
        break;
      case "recently_added":
        items = recentAll.slice(0, n).map(itemCard);
        break;
      case "pinned":
        items = resolvePins(m, h, user.id, ids, scope, pscope, row.pins ?? []).slice(
          0,
          row.limit ?? Number.POSITIVE_INFINITY,
        );
        break;
    }
    return { id: row.id, kind: row.kind, title, items };
  });

  return {
    continueListening: continueAll.slice(0, 12),
    recentlyAdded: recentAll.slice(0, 20),
    shortcuts: shortcutTiles.slice(0, 4),
    newEpisodes: (pod?.newEpisodes ?? []).slice(0, 12),
    rows,
  };
}

/**
 * Pinned tiles, in pin order. Everything goes through the same scoped lookups the browse routes use,
 * so a pin to something the member cannot (or can no longer) see resolves to nothing and is dropped.
 */
function resolvePins(
  m: MediaHttpDeps,
  h: HttpContext,
  userId: string,
  libraryIds: string[],
  scope: ReturnType<typeof musicScope>,
  pscope: ReturnType<typeof podcastScope>,
  pins: Pin[],
): HomeCard[] {
  const idsOf = (t: Pin["type"]) => [
    ...new Set(pins.flatMap((p) => (p.type === t && "id" in p ? [p.id] : []))),
  ];
  const cards = new Map<string, HomeCard>();
  const put = (key: string, c: HomeCard) => cards.set(key, c);

  for (const b of m.items.summariesByIds(userId, libraryIds, idsOf("book"))) {
    put(`book:${b.id}`, itemCard(b));
  }
  // A sermon pinned before sermons became their own kind is stored as a `book` pin: show it as a sermon.
  const sermonPins = m.sermons.byIds(userId, m.sermons.sermonLibraries(libraryIds), idsOf("book"));
  for (const s of sermonPins) put(`book:${s.id}`, itemCard({ ...s, kind: "sermon" as const }));
  for (const a of m.music.albumsByIds(scope, idsOf("album"))) put(`album:${a.id}`, itemCard(a));
  for (const p of m.podcasts?.queries.podcastsByIds(userId, pscope, idsOf("podcast")) ?? []) {
    put(`podcast:${p.id}`, {
      ...(p as unknown as Anyish),
      type: "podcast",
      id: p.id,
      title: p.title,
      ...(p.author ? { subtitle: p.author } : {}),
      coverHash: p.coverHash,
      coverId: p.coverHash ? p.id : null,
    } as HomeCard);
  }
  for (const a of m.music.artistsByIds(scope, idsOf("artist"))) {
    put(`artist:${a.id}`, {
      ...(a as unknown as Anyish),
      type: "artist",
      id: a.id,
      title: a.name,
      subtitle: `${a.albumCount} ${a.albumCount === 1 ? "album" : "albums"}`,
      coverHash: a.coverHash ?? null,
      coverId: a.coverHash ? (a.coverAlbumId ?? null) : null,
    } as HomeCard);
  }
  for (const g of m.music.genresByIds(scope, idsOf("genre"))) {
    put(`genre:${g.id}`, {
      ...(g as unknown as Anyish),
      type: "genre",
      id: g.id,
      title: g.name,
      subtitle: `${g.trackCount} ${g.trackCount === 1 ? "track" : "tracks"}`,
      coverHash: null,
      coverId: null,
    } as HomeCard);
  }
  const wantedPlaylists = new Set(idsOf("playlist"));
  if (wantedPlaylists.size > 0) {
    for (const p of m.playlists.list(userId, scope)) {
      if (!wantedPlaylists.has(p.id)) continue;
      put(`playlist:${p.id}`, {
        ...(p as unknown as Anyish),
        type: "playlist",
        id: p.id,
        title: p.name,
        subtitle: `${p.trackCount} ${p.trackCount === 1 ? "track" : "tracks"}`,
        coverHash: p.coverHash ?? null,
        coverId: p.coverHash ? (p.coverAlbumId ?? null) : null,
      } as HomeCard);
    }
  }
  const wantedLibraries = new Set(idsOf("library"));
  if (wantedLibraries.size > 0) {
    for (const a of h.svc.libraries.listAccessible(userId)) {
      if (!wantedLibraries.has(a.library.id)) continue;
      put(`library:${a.library.id}`, {
        type: "library",
        id: a.library.id,
        title: a.library.name,
        subtitle: a.library.kind,
        kind: a.library.kind,
        coverHash: null,
        coverId: null,
      } as HomeCard);
    }
  }
  if (pins.some((p) => p.type === "liked")) {
    const s = m.likes.summary(userId, scope);
    put("liked", {
      type: "liked",
      id: null,
      title: s.name,
      subtitle: `${s.trackCount} ${s.trackCount === 1 ? "track" : "tracks"}`,
      coverHash: null,
      coverId: null,
    } as HomeCard);
  }
  const out: HomeCard[] = [];
  for (const p of pins) {
    if (p.type === "view") {
      out.push({
        type: "view",
        id: null,
        view: p.view,
        title: VIEW_TITLE[p.view],
        coverHash: null,
        coverId: null,
      } as HomeCard);
      continue;
    }
    const c = cards.get(pinKeyOf(p));
    if (c) out.push(c);
  }
  return out;
}

/** Customizable Home: the layout, pins, and `GET /api/home` with its resolved rows. */
export function homeRoutes(app: HttpApp, h: HttpContext, m: MediaHttpDeps, db: Db): void {
  const store = createHomeLayoutStore({ db, now: m.now });

  /** Writes are limited per session like the other small per-member writes. */
  const writeLimit = (req: FastifyRequest) => {
    const { session } = requireUser(req);
    const r = h.svc.rateLimiters.progressWrite.hit(session.id);
    if (!r.allowed) h.refuse(req, "progress_write", r.retryAfterSec);
  };

  app.get("/api/home", async (req) => {
    const { user } = requireUser(req);
    return buildHome(app, h, m, req, store.get(user.id).layout);
  });

  app.get("/api/home/layout", async (req) => store.get(requireUser(req).user.id));

  app.put("/api/home/layout", async (req) => {
    const { user } = requireUser(req);
    writeLimit(req);
    const body = invalidLayout(HomeLayoutPut, req.body);
    store.put(user.id, body.layout);
    return store.get(user.id);
  });

  app.delete("/api/home/layout", async (req, reply) => {
    const { user } = requireUser(req);
    writeLimit(req);
    store.reset(user.id);
    return reply.code(204).send();
  });

  app.post("/api/home/pins", async (req) => {
    const { user } = requireUser(req);
    writeLimit(req);
    const body = parse(HomePinRequest, req.body);
    const cur = store.get(user.id);
    const r = addPin(
      cur.layout,
      body.pin,
      body.rowId,
      () => `pinned-${randomBytes(4).toString("hex")}`,
    );
    if (!r.ok) {
      if (r.error === "row_not_found") {
        throw new HttpError(404, "row_not_found", "pinned row not found");
      }
      throw new HttpError(
        409,
        r.error,
        r.error === "row_full"
          ? "this row has no room for more pins"
          : "Home has no room for another row",
      );
    }
    if (r.changed) store.put(user.id, r.layout);
    return store.get(user.id);
  });

  app.delete("/api/home/pins", async (req) => {
    const { user } = requireUser(req);
    writeLimit(req);
    const body = parse(HomePinRequest, req.body);
    const cur = store.get(user.id);
    const r = removePin(cur.layout, body.pin, body.rowId);
    if (r.changed) store.put(user.id, r.layout);
    return store.get(user.id);
  });
}
