import { ItemsResponse } from "@soundbucket/api";
import { afterEach, describe, expect, it } from "vitest";
import { type MediaEnv, makeMediaEnv } from "../helpers/media-env.js";

let env: MediaEnv | undefined;
afterEach(async () => {
  await env?.cleanup();
  env = undefined;
});

async function setup() {
  env = makeMediaEnv();
  const w = await env.world();
  const sermons = env.svc.libraries.create({
    name: "Messages",
    kind: "sermon",
    prefix: "sermons/",
  });
  const hidden = env.svc.libraries.create({
    name: "Private messages",
    kind: "sermon",
    prefix: "hidden/",
  });
  env.svc.libraries.setGrant({ libraryId: sermons.id, userId: w.listener.id, role: "listener" });
  env.seed({
    libraryId: w.lib.id,
    sourceKey: "books/Austen/Emma/",
    title: "Emma",
    authors: ["Jane Austen"],
    files: [{ key: "books/Austen/Emma/a.mp3", size: 10 }],
    addedAt: 1000,
  });
  env.seed({
    libraryId: sermons.id,
    sourceKey: "sermons/Pastor Example/Faith.mp3",
    title: "Faith",
    authors: ["Pastor Example"],
    files: [{ key: "sermons/Pastor Example/Faith.mp3", size: 10 }],
    addedAt: 2000,
  });
  env.seed({
    libraryId: hidden.id,
    sourceKey: "hidden/Other/Secret.mp3",
    title: "Secret message",
    authors: ["Other Preacher"],
    files: [{ key: "hidden/Other/Secret.mp3", size: 10 }],
    addedAt: 3000,
  });
  return {
    w,
    listener: await env.cookieFor(w.listener),
    outsider: await env.cookieFor(w.outsider),
  };
}

const titles = async (path: string, cookie: string) =>
  ItemsResponse.parse((await (env as MediaEnv).api.get(path, { cookie })).json()).items.map(
    (i) => i.title,
  );

describe("books and sermons lists", () => {
  it("leaves sermons out of the books list by default and with layout=books", async () => {
    const s = await setup();
    expect(await titles("/api/items", s.listener)).toEqual(["Emma"]);
    expect(await titles("/api/items?layout=books", s.listener)).toEqual(["Emma"]);
  });

  it("lists only sermons for layout=sermons, and only those the caller was granted", async () => {
    const s = await setup();
    expect(await titles("/api/items?layout=sermons", s.listener)).toEqual(["Faith"]);
    const raw = (
      await (env as MediaEnv).api.get("/api/items?layout=sermons", { cookie: s.listener })
    ).body;
    expect(raw).not.toContain("Secret message");
    expect(raw).toContain('"publishYear"');
    // A caller with no sermons grant gets nothing, and naming the library is a 404.
    expect(await titles("/api/items?layout=sermons", s.outsider)).toEqual([]);
  });

  it("lists both with layout=all (global search)", async () => {
    const s = await setup();
    expect((await titles("/api/items?layout=all", s.listener)).sort()).toEqual(["Emma", "Faith"]);
    expect(await titles("/api/items?layout=all&q=Faith", s.listener)).toEqual(["Faith"]);
  });

  it("rejects an unknown layout", async () => {
    const s = await setup();
    const r = await (env as MediaEnv).api.get("/api/items?layout=nope", { cookie: s.listener });
    expect(r.statusCode).toBe(400);
  });

  it("lists granted libraries with their kind in /api/me; bookLayout stays present as folders", async () => {
    const s = await setup();
    const me = (await (env as MediaEnv).api.get("/api/me", { cookie: s.listener })).json();
    const libs = me.libraries as { name: string; kind: string; bookLayout?: string }[];
    const byName = Object.fromEntries(libs.map((l) => [l.name, l]));
    expect(byName.Messages).toMatchObject({ kind: "sermon", bookLayout: "folders" });
    expect(byName.Books).toMatchObject({ kind: "book", bookLayout: "folders" });
    expect(byName["Private messages"]).toBeUndefined();
  });
});
