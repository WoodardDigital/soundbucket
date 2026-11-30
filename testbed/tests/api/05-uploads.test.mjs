import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { as, destructive, IDS, poll } from "./_ctx.mjs";

/** A tagged mp3 just over one 5 MiB chunk, so the upload takes two parts. */
function bigMp3(tag) {
  const dir = mkdtempSync(join(tmpdir(), "sbtb-up-"));
  const p = join(dir, "upload.mp3");
  const r = spawnSync("ffmpeg", [
    "-hide_banner",
    "-loglevel",
    "error",
    "-y",
    "-f",
    "lavfi",
    "-i",
    "anoisesrc=d=150:c=pink:a=0.3",
    "-c:a",
    "libmp3lame",
    "-b:a",
    "320k",
    "-metadata",
    `title=Uploaded ${tag}`,
    "-metadata",
    "artist=Testbed Uploader",
    "-metadata",
    "album_artist=Testbed Uploader",
    "-metadata",
    `album=Upload ${tag}`,
    "-metadata",
    "track=1/1",
    p,
  ]);
  if (r.status !== 0) throw new Error(`ffmpeg: ${r.stderr}`);
  const buf = readFileSync(p);
  rmSync(dir, { recursive: true, force: true });
  return buf;
}

test("chunked upload into the member's own library, scan, then delete", destructive(), async () => {
  const alice = await as("member");
  const me = await alice.get("/api/me");
  const lib = me.libraries.find((l) => l.id === IDS.libraries.alicePersonal);
  assert.ok(lib?.owned && lib.canUpload, "personal library, uploadable");
  const tag = Date.now().toString(36);
  const body = bigMp3(tag);
  const { upload } = await alice.post("/api/uploads", {
    libraryId: lib.id,
    files: [{ name: `upload-${tag}.mp3`, size: body.length }],
  });
  const file = upload.files[0];
  assert.equal(file.chunkCount, Math.ceil(body.length / upload.chunkBytes));
  assert.ok(file.chunkCount >= 2, "multi-part");
  const partPath = (n) => `/api/uploads/${upload.id}/files/${file.id}/parts/${n}`;
  // A wrong-sized part is refused.
  const bad = await alice.json("PUT", partPath(1), {
    rawBody: body.subarray(0, 10),
    headers: { "content-type": "application/octet-stream" },
    expect: 400,
  });
  assert.equal(bad.data.error.code, "bad_part_size");
  // Upload parts out of order.
  for (const n of [...Array(file.chunkCount).keys()].map((i) => i + 1).reverse()) {
    const chunk = body.subarray((n - 1) * upload.chunkBytes, n * upload.chunkBytes);
    const r = await alice.json("PUT", partPath(n), {
      rawBody: chunk,
      headers: { "content-type": "application/octet-stream" },
    });
    assert.equal(r.data.bytes, chunk.length);
  }
  const resumed = await alice.get(`/api/uploads/${upload.id}`);
  assert.equal(resumed.upload.files[0].receivedParts?.length ?? file.chunkCount, file.chunkCount);
  await alice.json("POST", `/api/uploads/${upload.id}/complete`, { expect: 202 });
  const done = await poll(
    "upload commit and scan",
    async () => {
      const { upload: u } = await alice.get(`/api/uploads/${upload.id}`);
      return (
        ["complete", "partial", "failed"].includes(u.status) &&
        ["done", "failed"].includes(u.scan) &&
        u
      );
    },
    { timeoutMs: 120_000 },
  );
  assert.equal(done.status, "complete", JSON.stringify(done.files));
  assert.equal(done.files[0].status, "committed");
  const { albums } = await alice.get(`/api/albums?library=${lib.id}&limit=200`);
  assert.ok(
    albums.some((a) => a.title === `Upload ${tag}`),
    "uploaded album scanned",
  );
  // Quota accounting, then delete what was uploaded.
  const me2 = await alice.get("/api/me");
  assert.ok(me2.quota.usedBytes >= body.length);
  const { groups } = await alice.get(`/api/uploaded?library=${lib.id}`);
  const g = groups.find((x) => x.title?.includes(tag) || x.folder?.includes(tag));
  assert.ok(g, "uploaded group listed");
  const del = await alice.del(`/api/uploaded/groups/${g.id}`);
  assert.ok(del.deleted >= 1);
  assert.ok(del.freedBytes >= body.length);
  // Another member cannot see the session.
  const bob = await as("member2");
  assert.equal((await bob.json("GET", `/api/uploads/${upload.id}`, { expect: 404 })).status, 404);
});

test("aborting an upload session frees it", destructive(), async () => {
  const alice = await as("member");
  const { upload } = await alice.post("/api/uploads", {
    libraryId: IDS.libraries.alicePersonal,
    files: [{ name: "never.mp3", size: 1000 }],
  });
  await alice.json("DELETE", `/api/uploads/${upload.id}`, { expect: 204 });
  const { upload: u } = await alice.get(`/api/uploads/${upload.id}`);
  assert.equal(u.status, "aborted");
});

test("admin sees open upload sessions; a listener without upload rights is refused", async () => {
  const admin = await as("admin");
  const a = await admin.get("/api/admin/uploads");
  assert.equal(a.enabled, true);
  assert.equal(a.readOnly, false);
  const bob = await as("member2");
  const r = await bob.json("POST", "/api/uploads", {
    body: { libraryId: IDS.libraries.music, files: [{ name: "x.mp3", size: 10 }] },
    expect: 403,
  });
  assert.equal(r.data.error.code, "upload_forbidden");
});
