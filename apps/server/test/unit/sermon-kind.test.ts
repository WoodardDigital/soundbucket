import { sql } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import { AuthError } from "../../src/auth/errors.js";
import { type MediaEnv, makeMediaEnv } from "../helpers/media-env.js";

let env: MediaEnv | undefined;
afterEach(async () => {
  await env?.cleanup();
  env = undefined;
});

async function setup() {
  const e = makeMediaEnv();
  env = e;
  const w = await e.world();
  const sermons = e.svc.libraries.create({ name: "Messages", kind: "sermon", prefix: "sermons/" });
  e.svc.libraries.setGrant({ libraryId: sermons.id, userId: w.listener.id, role: "listener" });
  const sermon = e.seed({
    libraryId: sermons.id,
    sourceKey: "sermons/Pastor/Faith.mp3",
    title: "Faith",
    authors: ["Pastor"],
    files: [{ key: "sermons/Pastor/Faith.mp3", size: 10, durationMs: 600_000 }],
  });
  const book = e.seed({
    libraryId: w.lib.id,
    sourceKey: "books/Emma/",
    title: "Emma",
    authors: ["Jane Austen"],
    files: [{ key: "books/Emma/1.mp3", size: 10, durationMs: 600_000 }],
  });
  return { e, w, sermons, sermon, book };
}

describe("sermons are their own kind", () => {
  it("stores items of a sermon library as kind sermon", async () => {
    const { e, sermon, book } = await setup();
    const kinds = Object.fromEntries(
      e.opened.db
        .all<{ id: string; kind: string }>(sql`SELECT id, kind FROM items`)
        .map((r) => [r.id, r.kind]),
    );
    expect(kinds[sermon.itemId]).toBe("sermon");
    expect(kinds[book.itemId]).toBe("book");
  });

  it("a books query cannot return a sermon, even when handed the sermon library", async () => {
    const { e, w, sermons, sermon, book } = await setup();
    const all = [w.lib.id, sermons.id];
    // The default kinds are books only; no layout filter is involved.
    const listed = e.items.list(w.listener.id, { libraryIds: all, limit: 50, offset: 0 });
    expect(listed.items.map((i) => i.id)).toEqual([book.itemId]);
    const searched = e.items.list(w.listener.id, {
      libraryIds: all,
      q: "Faith",
      limit: 50,
      offset: 0,
    });
    expect(searched.items).toEqual([]);
    expect(e.items.get(w.listener.id, all, sermon.itemId, () => true)).toBeNull();
    expect(e.items.get(w.listener.id, all, book.itemId, () => true)?.id).toBe(book.itemId);
    expect(
      e.items.summariesByIds(w.listener.id, all, [sermon.itemId, book.itemId]).map((i) => i.id),
    ).toEqual([book.itemId]);
    // Home book rows: put the sermon in progress and it still is not a book.
    e.progress.writeProgress(w.listener.id, sermon.itemId, {
      positionMs: 1000,
      durationMs: 600_000,
      isFinished: false,
      clientUpdatedAt: Date.now(),
      deviceId: "d",
      streamed: false,
    });
    const home = e.items.home(w.listener.id, all);
    expect(home.continueListening).toEqual([]);
    expect(home.recentlyAdded.map((i) => i.id)).toEqual([book.itemId]);
    // Asking for sermons explicitly is the only way in (the compat `layout=sermons` list).
    const explicit = e.items.list(w.listener.id, {
      libraryIds: all,
      kinds: ["sermon"],
      limit: 50,
      offset: 0,
    });
    expect(explicit.items.map((i) => i.id)).toEqual([sermon.itemId]);
  });

  it("reports sermon libraries as kind sermon in the library gauge", async () => {
    const { e, sermons } = await setup();
    expect(e.items.libraryStats().find((l) => l.library === sermons.id)).toMatchObject({
      kind: "sermon",
      items: 1,
    });
  });

  it("the sermons service lists by kind, not by layout", async () => {
    const { e, w, sermons } = await setup();
    expect(e.sermons.sermonLibraries([w.lib.id, sermons.id])).toEqual([sermons.id]);
  });
});

describe("legacy library input", () => {
  it("translates { kind: book, bookLayout: sermons } to kind sermon on create", async () => {
    const e = makeMediaEnv();
    env = e;
    const lib = e.svc.libraries.create({
      name: "Old client",
      kind: "book",
      prefix: "old/",
      bookLayout: "sermons",
    });
    expect(lib).toMatchObject({ kind: "sermon", bookLayout: "folders" });
  });

  it("refuses the sermons layout on music and podcast libraries", async () => {
    const e = makeMediaEnv();
    env = e;
    for (const kind of ["music", "podcast"] as const) {
      expect(() =>
        e.svc.libraries.create({ name: kind, kind, prefix: `${kind}/`, bookLayout: "sermons" }),
      ).toThrow(AuthError);
    }
  });

  it("refuses every kind change, by kind or by the legacy layout, and accepts no-ops", async () => {
    const e = makeMediaEnv();
    env = e;
    const book = e.svc.libraries.create({ name: "L", kind: "book", prefix: "l/" });
    const sermon = e.svc.libraries.create({ name: "S", kind: "sermon", prefix: "s/" });
    const music = e.svc.libraries.create({ name: "M", kind: "music", prefix: "m/" });
    const code = (fn: () => unknown) => {
      try {
        fn();
      } catch (err) {
        return err instanceof AuthError ? err.code : "other";
      }
      return "none";
    };
    expect(code(() => e.svc.libraries.update(book.id, { kind: "sermon" }))).toBe("kind_immutable");
    expect(code(() => e.svc.libraries.update(book.id, { bookLayout: "sermons" }))).toBe(
      "kind_immutable",
    );
    expect(code(() => e.svc.libraries.update(sermon.id, { kind: "book" }))).toBe("kind_immutable");
    expect(code(() => e.svc.libraries.update(sermon.id, { bookLayout: "folders" }))).toBe(
      "kind_immutable",
    );
    expect(code(() => e.svc.libraries.update(music.id, { kind: "book" }))).toBe("kind_immutable");
    expect(code(() => e.svc.libraries.update(music.id, { bookLayout: "sermons" }))).toBe(
      "invalid_book_layout",
    );
    expect(e.svc.libraries.get(book.id)?.kind).toBe("book");
    expect(e.svc.libraries.get(sermon.id)?.kind).toBe("sermon");
    expect(e.svc.libraries.get(music.id)?.kind).toBe("music");
    // No-ops succeed.
    expect(e.svc.libraries.update(book.id, { kind: "book", bookLayout: "folders" }).kind).toBe(
      "book",
    );
    expect(e.svc.libraries.update(sermon.id, { kind: "sermon", bookLayout: "sermons" }).kind).toBe(
      "sermon",
    );
    expect(e.svc.libraries.update(music.id, { name: "Tunes" }).name).toBe("Tunes");
  });
});
