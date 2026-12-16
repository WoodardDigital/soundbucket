/**
 * Customizable Home: the per-account row layout, pins, and the resolved rows
 * of `GET /api/home`. The layout is validated strictly: anything unknown is `400 invalid_layout`.
 */
import { z } from "zod";

export const HOME_MAX_ROWS = 20;
export const HOME_MAX_PINS = 30;
export const HOME_MAX_LIMIT = 30;

export const ROW_KINDS = [
  "shortcuts",
  "continue",
  "continue_books",
  "continue_podcasts",
  "new_episodes",
  "recently_added",
  "pinned",
] as const;
export const RowKind = z.enum(ROW_KINDS);
export type RowKind = z.infer<typeof RowKind>;

/** Items shown by a row of each kind when `limit` is not set (`pinned`: all of its pins). */
export const ROW_DEFAULT_LIMIT: Record<Exclude<RowKind, "pinned">, number> = {
  shortcuts: 8,
  continue: 12,
  continue_books: 6,
  continue_podcasts: 6,
  new_episodes: 10,
  recently_added: 20,
};

/** Row title when the member did not rename it. */
export const ROW_DEFAULT_TITLE: Record<RowKind, string> = {
  shortcuts: "Jump back in",
  continue: "Continue listening",
  continue_books: "Continue books",
  continue_podcasts: "Continue podcasts",
  new_episodes: "New episodes",
  recently_added: "Recently added",
  pinned: "Pinned",
};

export const VIEWS = [
  "books",
  "books_in_progress",
  "books_finished",
  "podcasts",
  "podcasts_latest",
  "music_albums",
  "music_artists",
  "music_playlists",
  "requests",
] as const;
export const View = z.enum(VIEWS);
export type View = z.infer<typeof View>;

export const VIEW_TITLE: Record<View, string> = {
  books: "Books",
  books_in_progress: "Books in progress",
  books_finished: "Finished books",
  podcasts: "Podcasts",
  podcasts_latest: "Latest episodes",
  music_albums: "Albums",
  music_artists: "Artists",
  music_playlists: "Playlists",
  requests: "Requests",
};

const pinId = z.string().min(1).max(100);

export const Pin = z.discriminatedUnion("type", [
  z
    .object({
      type: z.enum(["book", "podcast", "album", "artist", "playlist", "library", "genre"]),
      id: pinId,
    })
    .strict(),
  z.object({ type: z.literal("liked") }).strict(),
  z.object({ type: z.literal("view"), view: View }).strict(),
]);
export type Pin = z.infer<typeof Pin>;

export const HomeRow = z
  .object({
    id: z
      .string()
      .min(1)
      .max(40)
      .regex(/^[A-Za-z0-9_-]+$/),
    kind: RowKind,
    title: z.string().min(1).max(60).optional(),
    hidden: z.boolean().optional(),
    limit: z.number().int().min(1).max(HOME_MAX_LIMIT).optional(),
    pins: z.array(Pin).max(HOME_MAX_PINS).optional(),
  })
  .strict()
  .refine((r) => r.pins === undefined || r.kind === "pinned", {
    message: "pins are only allowed on pinned rows",
    path: ["pins"],
  });
export type HomeRow = z.infer<typeof HomeRow>;

export const HomeLayout = z
  .object({
    version: z.literal(1),
    rows: z.array(HomeRow).max(HOME_MAX_ROWS),
  })
  .strict()
  .refine((l) => new Set(l.rows.map((r) => r.id)).size === l.rows.length, {
    message: "row ids must be unique",
    path: ["rows"],
  });
export type HomeLayout = z.infer<typeof HomeLayout>;

export const HomeLayoutPut = z.object({ layout: HomeLayout }).strict();
export type HomeLayoutPut = z.infer<typeof HomeLayoutPut>;

export const HomeLayoutResponse = z.object({
  layout: HomeLayout,
  isDefault: z.boolean(),
  updatedAt: z.number().nullable(),
});
export type HomeLayoutResponse = z.infer<typeof HomeLayoutResponse>;

/** `POST` / `DELETE /api/home/pins`. */
export const HomePinRequest = z.object({ pin: Pin, rowId: z.string().min(1).max(40).optional() });
export type HomePinRequest = z.infer<typeof HomePinRequest>;

/** What Home shows before the member customizes it: today's Home. */
export const defaultHomeLayout = (): HomeLayout => ({
  version: 1,
  rows: [
    { id: "shortcuts", kind: "shortcuts" },
    { id: "continue", kind: "continue" },
    { id: "new_episodes", kind: "new_episodes" },
    { id: "recently_added", kind: "recently_added" },
  ],
});

/** Stable identity of a pin (two pins with the same key are the same thing). */
export const pinKey = (p: Pin): string =>
  p.type === "liked" ? "liked" : p.type === "view" ? `view:${p.view}` : `${p.type}:${p.id}`;

export const HomeCard = z
  .object({
    type: z.enum([
      "book",
      "podcast",
      "album",
      "artist",
      "playlist",
      "library",
      "genre",
      "liked",
      "view",
      "episode",
      "sermon",
    ]),
    id: z.string().nullable(),
    view: View.optional(),
    title: z.string(),
    subtitle: z.string().optional(),
    coverHash: z.string().nullable().optional(),
    coverId: z.string().nullable().optional(),
    progress: z
      .object({
        position: z.number(),
        duration: z.number(),
        updatedAt: z.number(),
      })
      .passthrough()
      .nullable()
      .optional(),
  })
  .passthrough();
export type HomeCard = z.infer<typeof HomeCard>;

export const HomeResolvedRow = z.object({
  id: z.string(),
  kind: RowKind,
  title: z.string(),
  items: z.array(HomeCard),
});
export type HomeResolvedRow = z.infer<typeof HomeResolvedRow>;
