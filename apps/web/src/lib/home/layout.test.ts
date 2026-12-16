import type { HomeCard, HomeLayout, Pin } from "@soundbucket/api";
import { HomeLayout as HomeLayoutSchema } from "@soundbucket/api";
import { describe, expect, it } from "vitest";
import {
  addPinToRow,
  addRow,
  canAddRow,
  cardDomain,
  cardHref,
  cardPin,
  defaultHomeLayout,
  effectiveLimit,
  isPinned,
  movePin,
  moveRow,
  newRowId,
  pinLabel,
  removePinFromRow,
  removeRow,
  renameRow,
  rowTitle,
  setLimit,
  shiftRow,
  stepLimit,
  toggleHidden,
} from "./layout";

const base = (): HomeLayout => defaultHomeLayout();
const ids = (l: HomeLayout) => l.rows.map((r) => r.id);
const book = (id: string): Pin => ({ type: "book", id });

describe("rows", () => {
  it("starts as today's Home", () => {
    expect(base().rows.map((r) => r.kind)).toEqual([
      "shortcuts",
      "continue",
      "new_episodes",
      "recently_added",
    ]);
  });

  it("reorders with moveRow and shiftRow, clamped at the ends", () => {
    expect(ids(moveRow(base(), "recently_added", 0))).toEqual([
      "recently_added",
      "shortcuts",
      "continue",
      "new_episodes",
    ]);
    expect(ids(shiftRow(base(), "continue", 1))).toEqual([
      "shortcuts",
      "new_episodes",
      "continue",
      "recently_added",
    ]);
    expect(shiftRow(base(), "shortcuts", -1)).toEqual(base());
    expect(shiftRow(base(), "recently_added", 1)).toEqual(base());
    expect(moveRow(base(), "nope", 0)).toEqual(base());
  });

  it("hides and shows without dropping the row", () => {
    const hidden = toggleHidden(base(), "continue");
    expect(hidden.rows.find((r) => r.id === "continue")?.hidden).toBe(true);
    expect(hidden.rows).toHaveLength(4);
    const shown = toggleHidden(hidden, "continue");
    expect(shown.rows.find((r) => r.id === "continue")).not.toHaveProperty("hidden");
  });

  it("sizes rows within 1..30, starting from the kind's default", () => {
    const l = base();
    const cont = l.rows.find((r) => r.id === "continue");
    expect(cont && effectiveLimit(cont)).toBe(12);
    expect(stepLimit(l, "continue", 1).rows[1]?.limit).toBe(13);
    expect(setLimit(l, "continue", 99).rows[1]?.limit).toBe(30);
    expect(setLimit(l, "continue", 0).rows[1]?.limit).toBe(1);
    expect(stepLimit(setLimit(l, "continue", 1), "continue", -1).rows[1]?.limit).toBe(1);
  });

  it("renames, and a blank or default title goes back to the default", () => {
    const named = renameRow(base(), "continue", "  Keep going  ");
    expect(rowTitle(named.rows[1] as never)).toBe("Keep going");
    expect(rowTitle(renameRow(named, "continue", "").rows[1] as never)).toBe("Continue listening");
    expect(renameRow(base(), "continue", "Continue listening").rows[1]).not.toHaveProperty("title");
    expect(renameRow(base(), "continue", "x".repeat(80)).rows[1]?.title).toHaveLength(60);
  });

  it("adds rows (a pinned row empty) with fresh ids, up to 20, and deletes", () => {
    const l = addRow(base(), "pinned", () => "abc");
    expect(l.rows.at(-1)).toEqual({ id: "pinned-abc", kind: "pinned", pins: [] });
    const n = addRow(l, "continue_books", () => "x");
    expect(n.rows.at(-1)).toEqual({ id: "continue_books-x", kind: "continue_books" });
    let again = 0;
    expect(newRowId(l, "pinned", () => (again++ === 0 ? "abc" : "def"))).toBe("pinned-def");
    expect(ids(removeRow(l, "pinned-abc"))).toEqual(ids(base()));
    let full = base();
    while (canAddRow(full)) full = addRow(full, "recently_added");
    expect(full.rows).toHaveLength(20);
    expect(addRow(full, "pinned")).toBe(full);
    expect(HomeLayoutSchema.safeParse(full).success).toBe(true);
  });
});

describe("pins", () => {
  const withRow = (pins: Pin[]): HomeLayout => ({
    version: 1,
    rows: [{ id: "p", kind: "pinned", pins }],
  });

  it("adds once, only to pinned rows, up to 30", () => {
    const l = addPinToRow(withRow([]), "p", book("a"));
    expect(l.rows[0]?.pins).toEqual([book("a")]);
    expect(addPinToRow(l, "p", book("a"))).toBe(l);
    expect(addPinToRow(base(), "continue", book("a"))).toEqual(base());
    const full = withRow(Array.from({ length: 30 }, (_, i) => book(`b${i}`)));
    expect(addPinToRow(full, "p", book("z"))).toBe(full);
  });

  it("removes, reorders and answers isPinned", () => {
    const l = withRow([book("a"), { type: "liked" }, { type: "view", view: "books" }]);
    expect(removePinFromRow(l, "p", { type: "liked" }).rows[0]?.pins).toEqual([
      book("a"),
      { type: "view", view: "books" },
    ]);
    expect(movePin(l, "p", 2, 0).rows[0]?.pins?.[0]).toEqual({ type: "view", view: "books" });
    expect(movePin(l, "p", 0, 9).rows[0]?.pins?.[2]).toEqual(book("a"));
    expect(isPinned(l, { type: "liked" })).toBe(true);
    expect(isPinned(l, { type: "view", view: "podcasts" })).toBe(false);
    expect(isPinned(l, book("a"), "other")).toBe(false);
  });

  it("labels pins from known names, and cards back into pins", () => {
    const names = new Map([["book:a", "Emma"]]);
    expect(pinLabel(book("a"), names)).toBe("Emma");
    expect(pinLabel(book("zz"))).toBe("Book");
    expect(pinLabel({ type: "liked" })).toBe("Liked Songs");
    expect(pinLabel({ type: "view", view: "books_in_progress" })).toBe("Books in progress");
    const card = (c: Partial<HomeCard>) => ({ title: "t", ...c }) as HomeCard;
    expect(cardPin(card({ type: "album", id: "x" }))).toEqual({ type: "album", id: "x" });
    expect(cardPin(card({ type: "liked", id: null }))).toEqual({ type: "liked" });
    expect(cardPin(card({ type: "episode", id: "e" }))).toBeNull();
    expect(cardPin(card({ type: "sermon", id: "s" }))).toBeNull();
  });
});

describe("cards", () => {
  const c = (x: Record<string, unknown>) => ({ title: "t", id: "i", ...x }) as unknown as HomeCard;

  it("links every kind of card", () => {
    expect(cardHref(c({ type: "book" }))).toBe("/books/i");
    expect(cardHref(c({ type: "sermon" }))).toBe("/sermons/i");
    expect(cardHref(c({ type: "podcast" }))).toBe("/podcasts/i");
    expect(cardHref(c({ type: "episode", podcastId: "p" }))).toBe("/podcasts/p");
    expect(cardHref(c({ type: "album" }))).toBe("/music/albums/i");
    expect(cardHref(c({ type: "artist" }))).toBe("/music/artists/i");
    expect(cardHref(c({ type: "playlist" }))).toBe("/music/playlists/i");
    expect(cardHref(c({ type: "genre" }))).toBe("/music/genres/i");
    expect(cardHref(c({ type: "liked", id: null }))).toBe("/music/liked");
    expect(cardHref(c({ type: "library", kind: "music" }))).toBe("/music");
    expect(cardHref(c({ type: "library", kind: "podcast" }))).toBe("/podcasts");
    expect(cardHref(c({ type: "view", id: null, view: "books_in_progress" }))).toBe(
      "/books?status=inprogress",
    );
    expect(cardHref(c({ type: "view", id: null, view: "requests" }))).toBe("/music/requests");
  });

  it("sorts cards into the Books, Music and Podcasts chips", () => {
    expect(cardDomain(c({ type: "book" }))).toBe("books");
    expect(cardDomain(c({ type: "sermon" }))).toBe("books");
    expect(cardDomain(c({ type: "genre" }))).toBe("music");
    expect(cardDomain(c({ type: "episode" }))).toBe("podcasts");
    expect(cardDomain(c({ type: "library", kind: "podcast" }))).toBe("podcasts");
    expect(cardDomain(c({ type: "view", view: "books_finished" }))).toBe("books");
    expect(cardDomain(c({ type: "view", view: "music_albums" }))).toBe("music");
    expect(cardDomain(c({ type: "view", view: "podcasts_latest" }))).toBe("podcasts");
  });
});
