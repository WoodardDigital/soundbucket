import assert from "node:assert/strict";
import { test } from "node:test";
import { as, destructive, FIXTURES, fakesSkip, IDS, now, poll, uuid } from "./_ctx.mjs";

const m4b = FIXTURES.books.find((b) => b.format === "m4b");
const multi = FIXTURES.books.find((b) => b.format === "mp3");

async function bookByTitle(api, title) {
  const { items } = await api.get(`/api/items?kind=book&limit=200`);
  return items.find((i) => i.title === title);
}

test("libraries: member list, storage summary, admin view and scan runs", async () => {
  const member = await as("member");
  const { libraries } = await member.get("/api/libraries");
  const kinds = new Set(libraries.map((l) => l.kind));
  for (const k of ["book", "music", "podcast"])
    assert.ok(kinds.has(k), `member sees a ${k} library`);
  for (const l of libraries) assert.equal(l.prefix, undefined, "prefix never shown to members");
  const summary = await member.get("/api/storage/summary");
  assert.ok(summary.libraries.length > 0);
  assert.equal(summary.totalBytes, undefined);
  const admin = await as("admin");
  const all = await admin.get("/api/admin/libraries");
  assert.ok(all.libraries.every((l) => typeof l.prefix === "string"));
  const lib = all.libraries.find((l) => l.kind === "book");
  const { runs } = await admin.get(`/api/libraries/${lib.id}/scans?limit=5`);
  assert.ok(runs.length > 0 && runs[0].counts);
  const podcastLib = all.libraries.find((l) => l.kind === "podcast");
  const r = await admin.json("POST", `/api/libraries/${podcastLib.id}/scan`, {
    body: {},
    expect: 400,
  });
  assert.equal(r.data.error.code, "unsupported_library_kind");
});

test("scan: a manual rescan finishes ok with nothing new", destructive(), async () => {
  const admin = await as("admin");
  const start = await admin.post(`/api/libraries/${IDS.libraries.books}/scan`, {});
  const run = await poll("scan", async () => {
    const r = await admin.get(`/api/libraries/${IDS.libraries.books}/scans/${start.run.id}`);
    return r.status !== "running" && r;
  });
  assert.equal(run.status, "ok");
  assert.equal(run.counts.new, 0);
});

test("books: list, search, detail with chapters, cover", async () => {
  const member = await as("member");
  const { items, total } = await member.get("/api/items?kind=book");
  assert.ok(total >= 2);
  const q = await member.get(
    `/api/items?kind=book&q=${encodeURIComponent(m4b.title.split(" ").pop())}`,
  );
  assert.ok(
    q.items.some((i) => i.title === m4b.title),
    "search finds the m4b",
  );
  const book = items.find((i) => i.title === m4b.title);
  const d = await member.get(`/api/items/${book.id}`);
  assert.equal(d.chapters.length, m4b.chapters, "m4b chapters");
  assert.equal(d.files.length, 1);
  assert.equal(d.asin, m4b.asin);
  for (const k of ["bucket", "key", "etag", "prefix"]) assert.equal(d[k], undefined);
  const mf = await member.get(`/api/items/${(await bookByTitle(member, multi.title)).id}`);
  assert.equal(mf.files.length, multi.files, "multi-file mp3 book");
  assert.ok(mf.chapters.length >= multi.files);
  const a = await member.json("GET", "/api/items/00000000-0000-4000-8000-000000000000", {
    expect: 404,
  });
  assert.equal(a.data.error.code, "not_found");
});

test("audnexus fills book metadata by ASIN", async (t) => {
  const skip = await fakesSkip();
  if (skip) return t.skip(skip);
  const member = await as("member");
  const book = await bookByTitle(member, m4b.title);
  const d = await poll("audnexus description", async () => {
    const x = await member.get(`/api/items/${book.id}`);
    return x.description && x;
  });
  assert.ok(d.description.length > 0);
});

test("streaming: presigned URLs honour Range; download proxy Range/416/ETag", async () => {
  const member = await as("member");
  const book = await bookByTitle(member, multi.title);
  const s = await member.get(`/api/items/${book.id}/stream`);
  assert.equal(s.files.length, multi.files);
  assert.ok(s.expiresAt > now());
  const media = await fetch(s.files[0].url, { headers: { range: "bytes=0-1023" } });
  assert.equal(media.status, 206);
  assert.equal((await media.arrayBuffer()).byteLength, 1024);
  const d = await member.get(`/api/items/${book.id}`);
  const file = d.files[0];
  const path = `/api/items/${book.id}/files/${file.id}/download`;
  const part = await member.raw("GET", path, { headers: { range: "bytes=10-19" } });
  assert.equal(part.status, 206);
  assert.equal(part.headers.get("content-range"), `bytes 10-19/${file.size}`);
  assert.match(part.headers.get("content-disposition") ?? "", /attachment/);
  const etag = part.headers.get("etag");
  assert.ok(etag);
  await part.arrayBuffer();
  const bad = await member.raw("GET", path, { headers: { range: `bytes=${file.size + 10}-` } });
  assert.equal(bad.status, 416);
  assert.equal(bad.headers.get("content-range"), `bytes */${file.size}`);
  await bad.arrayBuffer();
  const full = await member.raw("GET", path);
  assert.equal(full.status, 200);
  assert.equal((await full.arrayBuffer()).byteLength, file.size);
});

test("progress (last write wins), bookmarks, sync and home", destructive(), async () => {
  const member = await as("member");
  const book = await bookByTitle(member, m4b.title);
  const t0 = now();
  const body = (positionMs, clientUpdatedAt) => ({
    positionMs,
    durationMs: book.durationMs,
    isFinished: false,
    clientUpdatedAt,
    deviceId: "testbed-api",
    listenedMs: 1000,
  });
  const w = await member.put(`/api/progress/books/${book.id}`, body(5000, t0));
  assert.equal(w.applied, true);
  const stale = await member.put(`/api/progress/books/${book.id}`, body(1000, t0 - 10_000));
  assert.equal(stale.applied, false);
  assert.equal(stale.progress.positionMs, 5000);
  const { progress } = await member.get(`/api/progress?updatedSince=${t0 - 60_000}`);
  assert.ok(progress.some((p) => p.targetId === book.id && p.serverUpdatedAt));

  const id = uuid();
  const bm = await member.put(`/api/bookmarks/${id}`, {
    itemId: book.id,
    positionMs: 4000,
    note: "testbed",
    clientUpdatedAt: now(),
  });
  assert.equal(bm.applied, true);
  const listed = await member.get(`/api/items/${book.id}/bookmarks`);
  assert.ok(listed.bookmarks.some((b) => b.id === id));
  const since = now() - 1000;
  await member.del(`/api/bookmarks/${id}?clientUpdatedAt=${now()}`);
  const pulled = await member.get(`/api/bookmarks?updatedSince=${since - 5000}`);
  assert.ok(pulled.bookmarks.find((b) => b.id === id).deletedAt, "tombstone pulled");

  const sync = await member.post("/api/sync", {
    progress: [{ ...body(6000, now()), itemId: book.id, targetType: "book" }],
    bookmarks: [
      { op: "upsert", id: uuid(), itemId: book.id, positionMs: 100, clientUpdatedAt: now() },
    ],
    plays: [],
  });
  assert.equal(sync.progress[0].applied, true);
  assert.equal(sync.bookmarks[0].applied, true);
  const home = await member.get("/api/home");
  assert.ok(home.continueListening.some((x) => x.id === book.id));
  assert.ok(home.shortcuts.some((x) => x.kind === "book" && x.id === book.id));
  assert.ok(Array.isArray(home.newEpisodes));
});

test("isolation: a member without the audiobook library sees none of it", async () => {
  const bob = await as("member2");
  const alice = await as("member");
  const book = await bookByTitle(alice, m4b.title);
  const r = await bob.json("GET", `/api/items/${book.id}`, { expect: 404 });
  assert.equal(r.data.error.code, "not_found");
  const s = await bob.json("GET", `/api/items/${book.id}/stream`, { expect: 404 });
  assert.equal(s.status, 404);
  const { items } = await bob.get("/api/items?kind=book");
  assert.equal(items.length, 0);
  const { libraries } = await bob.get("/api/libraries");
  assert.ok(!libraries.some((l) => l.kind === "book"));
  // And bob's bookmarks/progress lists never include alice's rows.
  const { progress } = await bob.get("/api/progress");
  assert.ok(!progress.some((p) => p.targetId === book.id));
});
