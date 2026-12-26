/**
 * Pure logic of the customizable Home: editing a layout (reorder, hide, limits,
 * rows, pins), labels, and the links and filters of Home cards. Every function returns a new layout.
 */
import type { HomeCard, HomeLayout, HomeRow, Pin, RowKind } from "@soundbucket/api";
import {
  defaultHomeLayout,
  HOME_MAX_LIMIT,
  HOME_MAX_PINS,
  HOME_MAX_ROWS,
  pinKey,
  ROW_DEFAULT_LIMIT,
  ROW_DEFAULT_TITLE,
  VIEW_TITLE,
} from "../api/shared";

export { defaultHomeLayout, pinKey };

export const KIND_LABEL: Record<RowKind, string> = {
  shortcuts: "Jump back in tiles",
  continue: "Continue listening (books and episodes)",
  continue_books: "Continue books",
  continue_podcasts: "Continue podcasts",
  new_episodes: "New episodes",
  recently_added: "Recently added",
  pinned: "Pinned row (your picks)",
};
export const ADD_KINDS: RowKind[] = [
  "pinned",
  "continue",
  "continue_books",
  "continue_podcasts",
  "new_episodes",
  "recently_added",
  "shortcuts",
];

export const defaultTitle = (r: Pick<HomeRow, "kind">): string => ROW_DEFAULT_TITLE[r.kind];
export const rowTitle = (r: HomeRow): string => r.title ?? defaultTitle(r);

/** Items shown by a row: its limit, or the default of its kind (a pinned row: all of its pins). */
export function effectiveLimit(r: HomeRow): number {
  if (r.kind === "pinned") return r.limit ?? Math.max(1, r.pins?.length ?? 0);
  return r.limit ?? ROW_DEFAULT_LIMIT[r.kind];
}
export const MAX_LIMIT = HOME_MAX_LIMIT;
export const MAX_ROWS = HOME_MAX_ROWS;
export const MAX_PINS = HOME_MAX_PINS;

const patch = (l: HomeLayout, id: string, f: (r: HomeRow) => HomeRow): HomeLayout => ({
  ...l,
  rows: l.rows.map((r) => (r.id === id ? f(r) : r)),
});

export function moveRow(l: HomeLayout, id: string, to: number): HomeLayout {
  const from = l.rows.findIndex((r) => r.id === id);
  if (from < 0) return l;
  const dest = Math.max(0, Math.min(l.rows.length - 1, to));
  if (dest === from) return l;
  const rows = [...l.rows];
  const [r] = rows.splice(from, 1);
  rows.splice(dest, 0, r as HomeRow);
  return { ...l, rows };
}
export const shiftRow = (l: HomeLayout, id: string, by: -1 | 1): HomeLayout =>
  moveRow(l, id, l.rows.findIndex((r) => r.id === id) + by);

export const toggleHidden = (l: HomeLayout, id: string): HomeLayout =>
  patch(l, id, (r) => {
    const { hidden: _h, ...rest } = r;
    return r.hidden ? rest : { ...rest, hidden: true };
  });

export const setLimit = (l: HomeLayout, id: string, limit: number): HomeLayout =>
  patch(l, id, (r) => ({
    ...r,
    limit: Math.max(1, Math.min(HOME_MAX_LIMIT, Math.round(limit))),
  }));

export const stepLimit = (l: HomeLayout, id: string, by: -1 | 1): HomeLayout => {
  const r = l.rows.find((x) => x.id === id);
  return r ? setLimit(l, id, effectiveLimit(r) + by) : l;
};

/** Blank (or the default title) clears the custom title. */
export const renameRow = (l: HomeLayout, id: string, title: string): HomeLayout =>
  patch(l, id, (r) => {
    const { title: _t, ...rest } = r;
    const t = title.trim().slice(0, 60);
    return t && t !== defaultTitle(r) ? { ...rest, title: t } : rest;
  });

export const removeRow = (l: HomeLayout, id: string): HomeLayout => ({
  ...l,
  rows: l.rows.filter((r) => r.id !== id),
});

export const canAddRow = (l: HomeLayout): boolean => l.rows.length < HOME_MAX_ROWS;

/** A fresh row id no row of the layout uses. */
export function newRowId(l: HomeLayout, kind: RowKind, rand: () => string = randomId): string {
  const taken = new Set(l.rows.map((r) => r.id));
  let id = `${kind}-${rand()}`;
  while (taken.has(id)) id = `${kind}-${rand()}`;
  return id;
}
const randomId = () => Math.random().toString(36).slice(2, 8);

/** Appends a row of `kind` (a pinned row starts empty). */
export function addRow(l: HomeLayout, kind: RowKind, rand?: () => string): HomeLayout {
  if (!canAddRow(l)) return l;
  const id = newRowId(l, kind, rand);
  const row: HomeRow = kind === "pinned" ? { id, kind, pins: [] } : { id, kind };
  return { ...l, rows: [...l.rows, row] };
}

export const resetLayout = (): HomeLayout => defaultHomeLayout();

// ---- pins ----------------------------------------------------------------------------------------

const withPins = (l: HomeLayout, id: string, f: (p: Pin[]) => Pin[]): HomeLayout =>
  patch(l, id, (r) => (r.kind === "pinned" ? { ...r, pins: f(r.pins ?? []) } : r));

export function addPinToRow(l: HomeLayout, rowId: string, pin: Pin): HomeLayout {
  const row = l.rows.find((r) => r.id === rowId);
  if (row?.kind !== "pinned") return l;
  const pins = row.pins ?? [];
  if (pins.length >= HOME_MAX_PINS || pins.some((p) => pinKey(p) === pinKey(pin))) return l;
  return withPins(l, rowId, (p) => [...p, pin]);
}

export const removePinFromRow = (l: HomeLayout, rowId: string, pin: Pin): HomeLayout =>
  withPins(l, rowId, (p) => p.filter((x) => pinKey(x) !== pinKey(pin)));

export function movePin(l: HomeLayout, rowId: string, from: number, to: number): HomeLayout {
  return withPins(l, rowId, (pins) => {
    if (from < 0 || from >= pins.length) return pins;
    const dest = Math.max(0, Math.min(pins.length - 1, to));
    if (dest === from) return pins;
    const next = [...pins];
    const [p] = next.splice(from, 1);
    next.splice(dest, 0, p as Pin);
    return next;
  });
}

export const pinnedRows = (l: HomeLayout): HomeRow[] => l.rows.filter((r) => r.kind === "pinned");

/** Is `pin` in any pinned row (`rowId`: in that row)? */
export function isPinned(l: HomeLayout, pin: Pin, rowId?: string): boolean {
  return pinnedRows(l).some(
    (r) =>
      (rowId === undefined || r.id === rowId) &&
      (r.pins ?? []).some((p) => pinKey(p) === pinKey(pin)),
  );
}

// ---- cards -----------------------------------------------------------------------------------------

/** What a pin is called when its card is not at hand (the picker, the editor's pin list). */
export function pinLabel(pin: Pin, names: Map<string, string> = new Map()): string {
  if (pin.type === "liked") return "Liked Songs";
  if (pin.type === "view") return VIEW_TITLE[pin.view];
  return names.get(pinKey(pin)) ?? `${pin.type[0]?.toUpperCase()}${pin.type.slice(1)}`;
}

const VIEW_HREF: Record<string, string> = {
  books: "/books",
  books_in_progress: "/books?status=inprogress",
  books_finished: "/books?status=finished",
  podcasts: "/podcasts",
  podcasts_latest: "/podcasts",
  music_albums: "/music?tab=overview",
  music_artists: "/music?tab=artists",
  music_playlists: "/music?tab=playlists",
  requests: "/music/requests",
};

/** Where tapping a Home card goes. */
export function cardHref(c: HomeCard): string {
  const id = c.id ?? "";
  switch (c.type) {
    case "book":
      return `/books/${id}`;
    case "sermon":
      return `/sermons/${id}`;
    case "podcast":
      return `/podcasts/${id}`;
    case "episode":
      return `/podcasts/${(c as { podcastId?: string }).podcastId ?? id}`;
    case "album":
      return `/music/albums/${id}`;
    case "artist":
      return `/music/artists/${id}`;
    case "playlist":
      return `/music/playlists/${id}`;
    case "genre":
      return `/music/genres/${id}`;
    case "liked":
      return "/music/liked";
    case "library": {
      const kind = (c as { kind?: string }).kind;
      return kind === "music"
        ? "/music"
        : kind === "podcast"
          ? "/podcasts"
          : kind === "sermon"
            ? "/sermons"
            : "/books";
    }
    case "view":
      return VIEW_HREF[c.view ?? ""] ?? "/";
  }
}

export type Domain = "books" | "music" | "podcasts" | "other";

/** Which Home chip (Books, Music, Podcasts) a pinned card belongs to. */
export function cardDomain(c: HomeCard): Domain {
  switch (c.type) {
    case "book":
    case "sermon":
      return "books";
    case "podcast":
    case "episode":
      return "podcasts";
    case "album":
    case "artist":
    case "playlist":
    case "genre":
    case "liked":
      return "music";
    case "library": {
      const kind = (c as { kind?: string }).kind;
      return kind === "music" ? "music" : kind === "podcast" ? "podcasts" : "books";
    }
    case "view":
      return c.view?.startsWith("books")
        ? "books"
        : c.view?.startsWith("podcasts")
          ? "podcasts"
          : c.view?.startsWith("music") || c.view === "requests"
            ? "music"
            : "other";
  }
}

/** The fixed things the picker offers without a search. */
export const FIXED_PINS: { pin: Pin; label: string }[] = [
  { pin: { type: "liked" }, label: "Liked Songs" },
  ...(Object.keys(VIEW_TITLE) as (keyof typeof VIEW_TITLE)[]).map((view) => ({
    pin: { type: "view", view } as Pin,
    label: VIEW_TITLE[view],
  })),
];

/** The pin a Home card stands for (null: an auto card that cannot be pinned). */
export function cardPin(c: HomeCard): Pin | null {
  if (c.type === "liked") return { type: "liked" };
  if (c.type === "view") return c.view ? { type: "view", view: c.view } : null;
  if (c.type === "episode" || c.type === "sermon" || !c.id) return null;
  return { type: c.type, id: c.id };
}
