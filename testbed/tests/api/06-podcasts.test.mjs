import assert from "node:assert/strict";
import { before, test } from "node:test";
import { as, CATALOG, control, fakesSkip, IDS, LIVE, now, poll } from "./_ctx.mjs";

let skip = false;
before(async () => {
  skip = await fakesSkip();
});
const pod = CATALOG.podcasts[0];
const big = [...CATALOG.podcasts].sort((a, b) => b.episodes.length - a.episodes.length)[0];

async function show(api, title) {
  const { podcasts } = await api.get("/api/podcasts?limit=200");
  const p = podcasts.find((x) => x.title === title);
  assert.ok(p, `podcast ${title}`);
  return p;
}

test("discovery search goes to the iTunes-shaped fake", async (t) => {
  if (skip) return t.skip(skip);
  const m = await as("member");
  const { results } = await m.get(`/api/podcasts/discover?q=${encodeURIComponent(pod.title)}`);
  const hit = results.find((r) => r.title === pod.title);
  assert.ok(hit, "result for the catalog show");
  assert.match(hit.feedUrl, new RegExp(`/feeds/${pod.id}\\.xml$`));
});

test("shows, episodes, paging, search", async (t) => {
  if (skip) return t.skip(skip);
  const m = await as("member");
  const p = await show(m, big.title);
  assert.equal(p.followed, true);
  const d = await m.get(`/api/podcasts/${p.id}`);
  assert.equal(d.canManage, false, "alice did not add it");
  assert.equal(d.feedUrl, null, "feed URL hidden from non-managers");
  const page1 = await m.get(`/api/podcasts/${p.id}/episodes?limit=2`);
  assert.ok(page1.total >= big.episodes.length);
  assert.equal(page1.episodes.length, Math.min(2, page1.total));
  const page2 = await m.get(`/api/podcasts/${p.id}/episodes?limit=2&offset=2`);
  if (page1.total > 2) assert.notEqual(page2.episodes[0].id, page1.episodes[0].id);
  const s = await m.get(`/api/podcasts/search?q=${encodeURIComponent(big.title)}`);
  assert.ok(s.podcasts.some((x) => x.id === p.id));
  const latest = await m.get("/api/episodes?followed=1&limit=5");
  assert.ok(latest.total > 0);
});

test("adding and removing a feed (the adder manages it)", {
  skip: LIVE && "live mode",
}, async (t) => {
  if (skip) return t.skip(skip);
  const m = await as("member");
  const dup = await m.json("POST", "/api/podcasts", {
    body: { libraryId: IDS.libraries.podcasts, feedUrl: `http://fakes:9100/feeds/${pod.id}.xml` },
    expect: 409,
  });
  assert.equal(dup.data.error.code, "already_subscribed");
  assert.ok(dup.data.error.podcastId);
  const added = await m.json("POST", "/api/podcasts", {
    body: {
      libraryId: IDS.libraries.podcasts,
      feedUrl: `http://fakes:9100/feeds/${pod.id}.xml?copy=${now()}`,
    },
    expect: 201,
  });
  assert.equal(added.data.canManage, true);
  assert.ok(added.data.feedUrl);
  const blocked = await m.json("POST", "/api/podcasts", {
    body: { libraryId: IDS.libraries.podcasts, feedUrl: "http://169.254.169.254/latest/meta-data" },
    expect: 422,
  });
  assert.equal(blocked.data.error.code, "feed_url_blocked");
  await m.json("DELETE", `/api/podcasts/${added.data.id}`, { expect: 204 });
  await m.json("GET", `/api/podcasts/${added.data.id}`, { expect: 404 });
});

test("new episode via the fake, refresh, Home, hide, play, mark played", {
  skip: LIVE && "live mode",
}, async (t) => {
  if (skip) return t.skip(skip);
  const admin = await as("admin");
  const alice = await as("member");
  const bob = await as("member2");
  const p = await show(admin, pod.title);
  const before = (await admin.get(`/api/podcasts/${p.id}/episodes?limit=1`)).total;
  const title = `Fresh ${now().toString(36)}`;
  const ne = await control("POST", `/podcast/${pod.id}/new-episode`, { title, seconds: 6 });
  assert.ok(ne.status < 300, JSON.stringify(ne.data));
  // One refresh per show per 60 s: wait out a Retry-After from an earlier run.
  for (;;) {
    const r = await admin.json("POST", `/api/podcasts/${p.id}/refresh`, { expect: [202, 429] });
    if (r.status === 202) break;
    await new Promise((res) =>
      setTimeout(res, (Number(r.headers.get("retry-after")) || 5) * 1000 + 500),
    );
  }
  const ep = await poll(
    "new episode after refresh",
    async () => {
      const { episodes, total } = await admin.get(`/api/podcasts/${p.id}/episodes?limit=5`);
      return total > before && episodes.find((e) => e.title === title);
    },
    { timeoutMs: 60_000, intervalMs: 2000 },
  );
  // Alice follows the show: the episode is new on her Home.
  await alice.json("PUT", `/api/podcasts/${p.id}/follow`, { expect: 204 });
  let home = await alice.get("/api/home");
  assert.ok(
    home.newEpisodes.some((e) => e.id === ep.id),
    "on Home",
  );
  // Hide it from Home (per user), then undo.
  await alice.json("POST", "/api/home/hidden-episodes", {
    body: { episodeIds: [ep.id] },
    expect: 204,
  });
  home = await alice.get("/api/home");
  assert.ok(!home.newEpisodes.some((e) => e.id === ep.id), "hidden for alice");
  await bob.json("PUT", `/api/podcasts/${p.id}/follow`, { expect: 204 });
  const bobHome = await bob.get("/api/home");
  assert.ok(
    bobHome.newEpisodes.some((e) => e.id === ep.id),
    "bob unaffected by alice's hide",
  );
  await alice.json("DELETE", `/api/home/hidden-episodes/${ep.id}`, { expect: 204 });
  home = await alice.get("/api/home");
  assert.ok(
    home.newEpisodes.some((e) => e.id === ep.id),
    "back after undo",
  );

  // Play through the proxy (the enclosure is http on the fakes host).
  const s = await alice.get(`/api/episodes/${ep.id}/stream`);
  assert.equal(s.source, "proxy");
  assert.equal(s.url, `/api/episodes/${ep.id}/fetch`);
  const audio = await alice.raw("GET", s.url, { headers: { range: "bytes=0-99" } });
  assert.equal(audio.status, 206);
  assert.equal((await audio.arrayBuffer()).byteLength, 100);
  const dl = await alice.raw("GET", `${s.url}?dl=1`);
  assert.equal(dl.status, 200);
  assert.match(dl.headers.get("content-disposition") ?? "", /attachment/);
  await dl.arrayBuffer();

  // Mark played through /api/sync, as the PWA's multi-select does.
  const sync = await alice.post("/api/sync", {
    progress: [
      {
        itemId: ep.id,
        targetType: "episode",
        positionMs: 6000,
        durationMs: 6000,
        isFinished: true,
        clientUpdatedAt: now(),
        deviceId: "testbed-api",
      },
      {
        itemId: "00000000-0000-4000-8000-000000000000",
        targetType: "episode",
        positionMs: 0,
        durationMs: 1000,
        isFinished: true,
        clientUpdatedAt: now(),
        deviceId: "testbed-api",
      },
    ],
  });
  assert.equal(sync.progress[0].applied, true);
  assert.equal(sync.progress[1].error.code, "not_found");
  const detail = await alice.get(`/api/episodes/${ep.id}`);
  assert.equal(detail.progress.isFinished, true);
  home = await alice.get("/api/home");
  assert.ok(!home.newEpisodes.some((e) => e.id === ep.id), "played episodes leave Home");
  const unplayed = await alice.get(`/api/podcasts/${p.id}/episodes?filter=unplayed&limit=200`);
  assert.ok(!unplayed.episodes.some((e) => e.id === ep.id));
  await bob.json("DELETE", `/api/podcasts/${p.id}/follow`, { expect: 204 });
});

test("listeners never see the feed URL; unknown shows are 404", async (t) => {
  if (skip) return t.skip(skip);
  const admin = await as("admin");
  const p = await show(admin, pod.title);
  const bob = await as("member2");
  const d = await bob.get(`/api/podcasts/${p.id}`);
  assert.equal(d.feedUrl, null);
  await bob.json("GET", "/api/podcasts/00000000-0000-4000-8000-000000000000", { expect: 404 });
});
