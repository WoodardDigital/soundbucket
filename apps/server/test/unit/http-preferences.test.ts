import { afterEach, describe, expect, it } from "vitest";
import { type HttpEnv, makeHttpEnv, PASSWORD } from "../helpers/http-env.js";

let e: HttpEnv;
afterEach(async () => {
  await e?.cleanup();
});

async function setup() {
  e = makeHttpEnv({ auth: { requireTotp: "none" as const } });
  const admin = await e.addUser("root-admin", { admin: true });
  const adminAuth = { cookie: (await e.login(admin)).cookie };
  const mk = async (name: string, kind: string) =>
    (
      await e.api.post(
        "/api/admin/libraries",
        { name, kind, prefix: `${name.toLowerCase()}/` },
        adminAuth,
      )
    ).json().library.id as string;
  const books = await mk("Books", "book");
  const music = await mk("Music", "music");
  const secret = await mk("Secret", "music");
  const alice = await e.addUser("alice");
  const bob = await e.addUser("bobby");
  for (const lib of [books, music]) {
    e.svc.libraries.setGrant({ libraryId: lib, userId: alice.id, role: "listener" });
  }
  e.svc.libraries.setGrant({ libraryId: secret, userId: bob.id, role: "listener" });
  const auth = { cookie: (await e.login(alice)).cookie };
  return { auth, alice, bob, books, music, secret, adminAuth };
}

describe("PATCH /api/me/preferences", () => {
  it("starts empty, merges partial updates and returns them from /api/me", async () => {
    const s = await setup();
    expect((await e.api.get("/api/me", s.auth)).json().preferences).toEqual({});
    const a = await e.api.patch("/api/me/preferences", { homeFilter: "music" }, s.auth);
    expect(a.statusCode).toBe(200);
    expect(a.json().preferences).toEqual({ homeFilter: "music" });
    const b = await e.api.patch(
      "/api/me/preferences",
      { musicLibrary: s.music, musicView: "songs" },
      s.auth,
    );
    expect(b.json().preferences).toEqual({
      homeFilter: "music",
      musicLibrary: s.music,
      musicView: "songs",
    });
    // null = All libraries
    await e.api.patch("/api/me/preferences", { musicLibrary: null, booksLibrary: s.books }, s.auth);
    expect((await e.api.get("/api/me", s.auth)).json().preferences).toEqual({
      homeFilter: "music",
      musicLibrary: null,
      musicView: "songs",
      booksLibrary: s.books,
    });
  });

  it("saves the theme and Classic scheme alongside the views", async () => {
    const s = await setup();
    const a = await e.api.patch(
      "/api/me/preferences",
      { theme: "classic", classicScheme: "dark" },
      s.auth,
    );
    expect(a.statusCode).toBe(200);
    expect(a.json().preferences).toEqual({ theme: "classic", classicScheme: "dark" });
    const b = await e.api.patch("/api/me/preferences", { musicView: "songs" }, s.auth);
    expect(b.json().preferences).toEqual({
      theme: "classic",
      classicScheme: "dark",
      musicView: "songs",
    });
    await e.api.patch("/api/me/preferences", { theme: "modern", classicScheme: "system" }, s.auth);
    expect((await e.api.get("/api/me", s.auth)).json().preferences).toEqual({
      theme: "modern",
      classicScheme: "system",
      musicView: "songs",
    });
  });

  it("still accepts the pre-rename theme ids and key, and always answers with the new ones", async () => {
    const s = await setup();
    const a = await e.api.patch(
      "/api/me/preferences",
      { theme: "gmusic", gmusicScheme: "light" },
      s.auth,
    );
    expect(a.statusCode).toBe(200);
    expect(a.json().preferences).toEqual({ theme: "classic", classicScheme: "light" });
    const b = await e.api.patch("/api/me/preferences", { theme: "spotify" }, s.auth);
    expect(b.json().preferences).toEqual({ theme: "modern", classicScheme: "light" });
    // the new key wins when a client sends both
    const c = await e.api.patch(
      "/api/me/preferences",
      { classicScheme: "dark", gmusicScheme: "light" },
      s.auth,
    );
    expect(c.json().preferences).toEqual({ theme: "modern", classicScheme: "dark" });
  });

  it("reads rows stored before the rename with the new names", async () => {
    const s = await setup();
    e.svc.users.setPreferences(
      s.alice.id,
      JSON.stringify({ theme: "gmusic", gmusicScheme: "dark", musicView: "songs" }),
    );
    expect((await e.api.get("/api/me", s.auth)).json().preferences).toEqual({
      theme: "classic",
      classicScheme: "dark",
      musicView: "songs",
    });
    // a later patch merges onto the normalised row and rewrites it with the new names
    await e.api.patch("/api/me/preferences", { homeFilter: "all" }, s.auth);
    const stored = JSON.parse(e.svc.users.getById(s.alice.id)?.preferences ?? "{}");
    expect(stored).toEqual({
      theme: "classic",
      classicScheme: "dark",
      musicView: "songs",
      homeFilter: "all",
    });
  });

  it("rejects unknown keys, bad values and anonymous callers", async () => {
    const s = await setup();
    for (const body of [
      { nope: 1 },
      { homeFilter: "radio" },
      { musicView: "radio" },
      { podcastsLibrary: null },
      { theme: "neon" },
      { theme: "Modern" },
      { classicScheme: "auto" },
      { classicScheme: null },
    ]) {
      const r = await e.api.patch("/api/me/preferences", body, s.auth);
      expect(r.statusCode).toBe(400);
      expect(r.json().error.code).toBe("invalid_request");
    }
    expect((await e.api.patch("/api/me/preferences", { homeFilter: "all" })).statusCode).toBe(401);
  });

  it("refuses missing, wrong-kind and other users' libraries with 400", async () => {
    const s = await setup();
    const missing = await e.api.patch("/api/me/preferences", { booksLibrary: "nope" }, s.auth);
    expect(missing.statusCode).toBe(400);
    expect(missing.json().error.code).toBe("invalid_library");
    const kind = await e.api.patch("/api/me/preferences", { booksLibrary: s.music }, s.auth);
    expect(kind.statusCode).toBe(400);
    expect(kind.json().error.code).toBe("invalid_library_kind");
    const other = await e.api.patch("/api/me/preferences", { musicLibrary: s.secret }, s.auth);
    expect(other.statusCode).toBe(400);
    expect(other.json().error.code).toBe("invalid_library");
    expect((await e.api.get("/api/me", s.auth)).json().preferences).toEqual({});
  });

  it("reads a library that is no longer accessible or gone as null", async () => {
    const s = await setup();
    await e.api.patch(
      "/api/me/preferences",
      { musicLibrary: s.music, booksLibrary: s.books, musicView: "artists" },
      s.auth,
    );
    e.svc.libraries.removeGrant(s.music, s.alice.id);
    expect((await e.api.get("/api/me", s.auth)).json().preferences).toEqual({
      musicLibrary: null,
      booksLibrary: s.books,
      musicView: "artists",
    });
    e.opened.sqlite.prepare("DELETE FROM libraries WHERE id = ?").run(s.books);
    expect((await e.api.get("/api/me", s.auth)).json().preferences.booksLibrary).toBeNull();
  });

  it("keeps preferences per user and survives corrupt stored JSON", async () => {
    const s = await setup();
    await e.api.patch("/api/me/preferences", { homeFilter: "books" }, s.auth);
    const bobAuth = { cookie: (await e.login({ username: "bobby", password: PASSWORD })).cookie };
    expect((await e.api.get("/api/me", bobAuth)).json().preferences).toEqual({});
    e.opened.sqlite
      .prepare("UPDATE users SET preferences = ? WHERE id = ?")
      .run("{oops", s.alice.id);
    expect((await e.api.get("/api/me", s.auth)).json().preferences).toEqual({});
    const r = await e.api.patch("/api/me/preferences", { musicView: "songs" }, s.auth);
    expect(r.json().preferences).toEqual({ musicView: "songs" });
  });
});
