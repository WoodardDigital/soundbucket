/**
 * Uploads into Drive (PHASE6-SPEC 6a.10 to 6a.12): resumable sessions against the fake Drive, staging and
 * publish by move, recovery, the write guard, sharing. Nothing here talks to a real Google endpoint and
 * the S3 registry is a spy that fails on any use.
 */
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { uploadedObjects, uploadFiles, uploads as uploadsTable } from "../../src/db/schema.js";
import { nextPartOf, sequenceOf, skipBytes } from "../../src/drive/uploads.js";
import { DriveWriteRefusedError } from "../../src/drive/write-guard.js";
import type { GoogleClient } from "../../src/google/client.js";
import { DriveApi } from "../../src/google/drive.js";
import { PRODUCTION_ENDPOINTS } from "../../src/google/endpoints.js";
import { CrashError } from "../../src/uploads/index.js";
import { driveSettings } from "../helpers/drive-env.js";
import { makeDriveMediaEnv, OK_PROBE } from "../helpers/drive-media-env.js";

const CHUNK = 262_144;
const pattern = (n: number, seed = 0): Buffer => {
  const b = Buffer.alloc(n);
  for (let i = 0; i < n; i++) b[i] = (i * 7 + seed) % 251;
  b.write("ID3\x03\x00\x00\x00\x00\x00\x00", 0, "latin1");
  return b;
};

type Env = Awaited<ReturnType<typeof makeDriveMediaEnv>>;
let e: Env;
afterEach(async () => {
  await e?.cleanup();
});

async function setup(
  o: {
    chunk?: number;
    scope?: "read" | "write";
    config?: Parameters<typeof makeDriveMediaEnv>[0] extends infer P
      ? P extends { config?: infer C }
        ? C
        : never
      : never;
    s3ReadOnly?: boolean;
    fault?: (p: string) => void | Promise<void>;
  } = {},
) {
  e = await makeDriveMediaEnv({
    config: o.config,
    uploads: {
      chunkBytes: o.chunk ?? CHUNK,
      env: o.s3ReadOnly ? { SB_S3_READ_ONLY: "true" } : {},
      fault: o.fault,
    },
  });
  const owner = await e.user("owner");
  const folder = e.fake.addFolder("Audio");
  const lib = await e.library(owner, folder, "Drive Books", "book", o.scope ?? "write");
  await e.scans.idle();
  return { owner, folder, libId: lib.id, connectionId: lib.connectionId, created: lib.res };
}

const put = (cookie: string, uploadId: string, fileId: string, n: number, body: Buffer) =>
  e.app.inject({
    method: "PUT",
    url: `/api/uploads/${uploadId}/files/${fileId}/parts/${n}`,
    headers: {
      cookie,
      origin: e.publicUrl as string,
      "content-type": "application/octet-stream",
    },
    payload: body,
  });

async function create(
  cookie: string,
  libraryId: string,
  files: { name: string; body: Buffer }[],
  hints: Record<string, string> = { author: "Homer", title: "The Odyssey" },
) {
  const r = await e.api.post(
    "/api/uploads",
    { libraryId, files: files.map((f) => ({ name: f.name, size: f.body.length })), hints },
    { cookie },
  );
  return r;
}

/** Send every part of every file in order. */
async function sendAll(
  cookie: string,
  session: { id: string; chunkBytes: number; files: { id: string; chunkCount: number }[] },
  bodies: Buffer[],
) {
  for (const [i, f] of session.files.entries()) {
    for (let n = 1; n <= f.chunkCount; n++) {
      const body = (bodies[i] as Buffer).subarray(
        (n - 1) * session.chunkBytes,
        n * session.chunkBytes,
      );
      const r = await put(cookie, session.id, f.id, n, body);
      if (r.statusCode !== 200) throw new Error(`part ${n}: ${r.statusCode} ${r.body}`);
    }
  }
}

async function settle(cookie: string, id: string) {
  for (let i = 0; i < 200; i++) {
    const r = await e.api.get(`/api/uploads/${id}`, { cookie });
    const u = r.json().upload;
    if (
      !["open", "completing"].includes(u.status) &&
      (u.scan === null || u.scan === "done" || u.scan === "failed")
    ) {
      return u;
    }
    await new Promise((res) => setTimeout(res, 50));
  }
  throw new Error("upload did not settle");
}

const driveFiles = () => [...e.fake.files.values()];
const named = (name: string) => driveFiles().filter((f) => f.name === name);
const stagingFolders = () =>
  driveFiles().filter((f) => f.name === ".soundbucket-incoming" && !f.trashed);

describe("book upload end to end", () => {
  it("stages in Drive, publishes by move, skips SoundBucket quota, never touches S3", async () => {
    const { owner, libId } = await setup({ s3ReadOnly: true });
    const a = pattern(600_000, 1);
    const b = pattern(300_000, 2);
    const r = await create(owner.cookie, libId, [
      { name: "01 Book One.mp3", body: a },
      { name: "02 Book Two.mp3", body: b },
    ]);
    expect(r.statusCode).toBe(201);
    const s = r.json().upload;
    // Drive: no quota block, one part in flight per file, chunks aligned to 256 KiB.
    expect(s.quota).toBeNull();
    expect(s.maxParallelParts).toBe(1);
    expect(s.chunkBytes % 262_144).toBe(0);
    expect(driveFiles().some((f) => f.name === ".soundbucket-incoming")).toBe(false); // nothing at session start
    await sendAll(owner.cookie, s, [a, b]);
    const sentBytes = e.fake.uploadedBytes;
    expect(sentBytes).toBe(a.length + b.length);
    const done = await e.app.inject({
      method: "POST",
      url: `/api/uploads/${s.id}/complete`,
      headers: { cookie: owner.cookie, origin: e.publicUrl as string },
    });
    expect(done.statusCode).toBe(202);
    const fin = await settle(owner.cookie, s.id);
    expect(fin.status).toBe("complete");
    expect(fin.files.map((f: { status: string }) => f.status)).toEqual(["committed", "committed"]);
    // Publish is a move: no byte was sent again, and the files sit in Author/Title/.
    expect(e.fake.uploadedBytes).toBe(sentBytes);
    const homer = named("Homer")[0];
    const title = driveFiles().find((f) => f.name === "The Odyssey");
    expect(title?.parents).toEqual([homer?.id]);
    const books = driveFiles().filter((f) => f.parents.includes(title?.id as string));
    expect(books).toHaveLength(2);
    expect(books.map((f) => f.size).sort()).toEqual([300_000, 600_000]);
    expect(books.map((f) => f.content?.equals(a) || f.content?.equals(b))).toEqual([true, true]);
    // The per-upload staging folder went to the bin; nothing stays in staging.
    const up = driveFiles().find((f) => f.name === s.id);
    expect(up?.trashed).toBe(true);
    // Ledger rows exist, do not count, and the user's quota is untouched.
    const rows = e.opened.db.select().from(uploadedObjects).all();
    expect(rows).toHaveLength(2);
    expect(rows.every((r2) => r2.countsTowardQuota === false && r2.remoteId !== null)).toBe(true);
    const me = (await e.api.get("/api/me", { cookie: owner.cookie })).json();
    expect(me.quota.usedBytes).toBe(0);
    // The probe saw loopback proxy URLs only.
    expect(e.probedUrls).toHaveLength(2);
    for (const p of e.probedUrls) {
      expect(p.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/p\/[0-9a-f]{64}\/file\.mp3$/);
    }
    expect(e.s3Calls).toEqual([]);
  });

  it("the library list says whether a Drive library can take uploads, and why not", async () => {
    const { owner, libId } = await setup({ scope: "read" });
    const list = (await e.api.get("/api/libraries", { cookie: owner.cookie })).json().libraries;
    expect(list[0]).toMatchObject({
      id: libId,
      storageType: "gdrive",
      private: true,
      uploads: { available: false, reason: "drive_read_scope" },
    });
    const r = await create(owner.cookie, libId, [{ name: "01.mp3", body: pattern(1000) }]);
    expect(r.statusCode).toBe(409);
    expect(r.json().error).toMatchObject({
      code: "drive_write_unavailable",
      details: { reason: "drive_read_scope" },
    });
    expect(e.opened.db.select().from(uploadsTable).all()).toHaveLength(0);
    expect(e.fake.requests.some((q) => q.method === "POST" && q.path.includes("upload"))).toBe(
      false,
    );
  });

  it("SB_DRIVE_READ_ONLY refuses before any Google call", async () => {
    const { owner, libId } = await setup({ config: { readOnly: true } });
    const before = e.fake.requests.length;
    const r = await create(owner.cookie, libId, [{ name: "01.mp3", body: pattern(1000) }]);
    expect(r.json().error.details.reason).toBe("drive_read_only");
    expect(e.fake.requests.length).toBe(before);
  });
});

describe("parts: order, duplicates, failure, expiry", () => {
  it("a re-sent part is a no-op, a part out of order is 409 with the next part", async () => {
    const { owner, libId } = await setup();
    const a = pattern(600_000, 3);
    const s = (await create(owner.cookie, libId, [{ name: "01 One.mp3", body: a }])).json().upload;
    const f = s.files[0];
    expect((await put(owner.cookie, s.id, f.id, 1, a.subarray(0, CHUNK))).statusCode).toBe(200);
    const bytes = e.fake.uploadedBytes;
    const again = await put(owner.cookie, s.id, f.id, 1, a.subarray(0, CHUNK));
    expect(again.statusCode).toBe(200); // reply was lost, client re-sent
    expect(e.fake.uploadedBytes).toBe(bytes); // not forwarded
    const skipAhead = await put(owner.cookie, s.id, f.id, 3, a.subarray(2 * CHUNK));
    expect(skipAhead.statusCode).toBe(409);
    expect(skipAhead.json().error).toMatchObject({ code: "part_out_of_order", nextPart: 2 });
    expect((await put(owner.cookie, s.id, f.id, 2, a.subarray(CHUNK, 2 * CHUNK))).statusCode).toBe(
      200,
    );
    expect((await put(owner.cookie, s.id, f.id, 3, a.subarray(2 * CHUNK))).statusCode).toBe(200);
    const view = (await e.api.get(`/api/uploads/${s.id}`, { cookie: owner.cookie })).json().upload;
    expect(view.files[0].status).toBe("uploading");
  });

  it("a part cut mid-chunk resumes: the leading bytes Drive already holds are skipped", async () => {
    const { owner, libId } = await setup({ chunk: 2 * CHUNK });
    const a = pattern(900_000, 4); // parts of 524288 and 375712
    const s = (await create(owner.cookie, libId, [{ name: "01 One.mp3", body: a }])).json().upload;
    const f = s.files[0];
    expect(s.chunkBytes).toBe(2 * CHUNK);
    // Drive commits one 256 KiB block of part 1, then the connection resets.
    e.fake.cutUpload.push({ commitBytes: CHUNK, times: 1 });
    const first = await put(owner.cookie, s.id, f.id, 1, a.subarray(0, 2 * CHUNK));
    expect(first.statusCode).toBe(502);
    expect(first.json().error.code).toBe("storage_error");
    expect(first.headers["retry-after"]).toBeDefined();
    const status = (await e.api.get(`/api/uploads/${s.id}`, { cookie: owner.cookie })).json()
      .upload;
    expect(status.files[0].receivedBytes).toBe(CHUNK);
    expect(status.files[0].receivedParts).toEqual([]); // part 1 is only half there
    const sentBefore = e.fake.uploadedBytes;
    // The client re-sends the whole part; the server drops the first 256 KiB and forwards the rest.
    expect((await put(owner.cookie, s.id, f.id, 1, a.subarray(0, 2 * CHUNK))).statusCode).toBe(200);
    expect(e.fake.uploadedBytes - sentBefore).toBe(CHUNK);
    expect((await put(owner.cookie, s.id, f.id, 2, a.subarray(2 * CHUNK))).statusCode).toBe(200);
    const sess = [...e.fake.sessions.values()][0];
    expect(sess?.fileId).toBeDefined();
    expect(e.fake.files.get(sess?.fileId as string)?.content?.equals(a)).toBe(true); // byte-exact
  });

  it("an expired session URI restarts that file from part 1", async () => {
    const { owner, libId } = await setup();
    const a = pattern(600_000, 5);
    const s = (await create(owner.cookie, libId, [{ name: "01 One.mp3", body: a }])).json().upload;
    const f = s.files[0];
    expect((await put(owner.cookie, s.id, f.id, 1, a.subarray(0, CHUNK))).statusCode).toBe(200);
    e.fake.expireSessions();
    const r = await put(owner.cookie, s.id, f.id, 2, a.subarray(CHUNK, 2 * CHUNK));
    expect(r.statusCode).toBe(409);
    expect(r.json().error).toMatchObject({ code: "upload_restart", nextPart: 1 });
    await sendAll(owner.cookie, s, [a]); // start over
    const done = await e.app.inject({
      method: "POST",
      url: `/api/uploads/${s.id}/complete`,
      headers: { cookie: owner.cookie, origin: e.publicUrl as string },
    });
    expect(done.statusCode).toBe(202);
    expect((await settle(owner.cookie, s.id)).status).toBe("complete");
  });

  it("storageQuotaExceeded on a service account flips the library to the Shared Drive reason", async () => {
    const { owner, libId } = await setup();
    const a = pattern(300_000, 6);
    e.fake.faults.push({
      match: /^POST \/upload\/drive\/v3\/files$/,
      status: 403,
      body: { error: { code: 403, errors: [{ reason: "storageQuotaExceeded" }] } },
    });
    const s = (await create(owner.cookie, libId, [{ name: "01 One.mp3", body: a }])).json().upload;
    const r = await put(owner.cookie, s.id, s.files[0].id, 1, a.subarray(0, CHUNK));
    expect(r.statusCode).toBe(409);
    expect(r.json().error).toMatchObject({
      code: "drive_write_unavailable",
      details: { reason: "drive_storage_full" },
    });
    const next = await create(owner.cookie, libId, [{ name: "02.mp3", body: a }]);
    expect(next.json().error.details.reason).toBe("drive_storage_full"); // sticky
  });
});

describe("complete: placement, name clash, restart, delete", () => {
  async function upload(cookie: string, libId: string, name: string, a: Buffer) {
    const s = (await create(cookie, libId, [{ name, body: a }])).json().upload;
    await sendAll(cookie, s, [a]);
    await e.app.inject({
      method: "POST",
      url: `/api/uploads/${s.id}/complete`,
      headers: { cookie, origin: e.publicUrl as string },
    });
    return { s, fin: await settle(cookie, s.id) };
  }

  it("an existing destination is never overwritten (destination_exists) and staging is cleaned", async () => {
    const { owner, libId } = await setup();
    const a = pattern(40_000, 7);
    expect((await upload(owner.cookie, libId, "01 One.mp3", a)).fin.status).toBe("complete");
    const again = await upload(owner.cookie, libId, "01 One.mp3", a);
    expect(again.fin.status).toBe("failed");
    expect(again.fin.files[0]).toMatchObject({
      status: "rejected",
      rejectCode: "destination_exists",
    });
    // One file at the destination; the second staged copy was trashed.
    const title = driveFiles().find((f) => f.name === "The Odyssey");
    expect(
      driveFiles().filter((f) => f.parents.includes(title?.id as string) && !f.trashed),
    ).toHaveLength(1);
    expect(driveFiles().filter((f) => f.name === again.s.files[0].id && !f.trashed)).toHaveLength(
      0,
    );
  });

  it("deleting an upload is a trash, only for ledger rows; a pre-existing file cannot be touched", async () => {
    const { owner, libId, folder } = await setup();
    const pre = e.fake.addFile("old.mp3", pattern(2000), { parents: [folder.id] });
    const a = pattern(40_000, 8);
    await upload(owner.cookie, libId, "01 One.mp3", a);
    const groups = (await e.api.get("/api/uploaded", { cookie: owner.cookie })).json().groups;
    expect(groups).toHaveLength(1);
    const del = await e.api.delete(`/api/uploaded/groups/${groups[0].id}`, {
      cookie: owner.cookie,
    });
    expect(del.statusCode).toBe(200);
    expect(del.json()).toMatchObject({ deleted: 1, failed: [] });
    const title = driveFiles().find((f) => f.name === "The Odyssey");
    const moved = driveFiles().filter((f) => f.parents.includes(title?.id as string));
    expect(moved.every((f) => f.trashed)).toBe(true);
    expect(e.fake.files.has(moved[0]?.id as string)).toBe(true); // recoverable, never permanently removed
    // The pre-existing file is untouched, and the guard refuses (and counts) an attempt on it.
    expect(e.fake.files.get(pre.id)?.trashed).toBe(false);
    const w = e.drive.uploads?.writer;
    await expect(w?.trash({ credentialId: "x" }, libId, pre.id)).rejects.toBeInstanceOf(
      DriveWriteRefusedError,
    );
  });

  it("a crash after the move re-drives exactly once: one file, one ledger row", async () => {
    let crash = true;
    const { owner, libId } = await setup({
      fault: (p) => {
        if (p === "after_copy" && crash) throw new CrashError();
      },
    });
    const a = pattern(40_000, 9);
    const s = (await create(owner.cookie, libId, [{ name: "01 One.mp3", body: a }])).json().upload;
    await sendAll(owner.cookie, s, [a]);
    await e.app.inject({
      method: "POST",
      url: `/api/uploads/${s.id}/complete`,
      headers: { cookie: owner.cookie, origin: e.publicUrl as string },
    });
    await e.uploads.committer.idle();
    expect(
      e.opened.db.select().from(uploadsTable).where(eq(uploadsTable.id, s.id)).get()?.status,
    ).toBe("completing");
    expect(e.opened.db.select().from(uploadedObjects).all()).toHaveLength(0);
    crash = false;
    expect(e.uploads.recover()).toBe(1);
    await e.uploads.committer.idle();
    expect((await settle(owner.cookie, s.id)).status).toBe("complete");
    expect(e.opened.db.select().from(uploadedObjects).all()).toHaveLength(1);
    const title = driveFiles().find((f) => f.name === "The Odyssey");
    expect(driveFiles().filter((f) => f.parents.includes(title?.id as string))).toHaveLength(1);
  });

  it("aborting a session trashes its staging folder; the janitor reaps orphans and expired sessions", async () => {
    const { owner, libId } = await setup();
    const a = pattern(600_000, 10);
    const s = (await create(owner.cookie, libId, [{ name: "01 One.mp3", body: a }])).json().upload;
    await put(owner.cookie, s.id, s.files[0].id, 1, a.subarray(0, CHUNK));
    const staged = driveFiles().find((f) => f.name === s.id);
    expect(staged?.trashed).toBe(false);
    expect((await e.api.delete(`/api/uploads/${s.id}`, { cookie: owner.cookie })).statusCode).toBe(
      204,
    );
    expect(e.fake.files.get(staged?.id as string)?.trashed).toBe(true);
    // An orphan: a staging folder no session knows, older than the TTL.
    const root = stagingFolders()[0];
    const old = new Date(Date.now() - 4 * 86_400_000).toISOString();
    const orphanName = randomUUID();
    const orphan = e.fake.addFolder(orphanName, {
      parents: [root?.id as string],
      createdTime: old,
      appProperties: { sb_upload: orphanName },
    });
    const fresh = e.fake.addFolder(randomUUID(), { parents: [root?.id as string] });
    // Things SoundBucket did not create, old enough to be swept if it were not conservative: a UUID
    // name without our mark, a mark for another id, a plain name, and a file of ours' shape.
    const foreignName = randomUUID();
    const foreign = [
      e.fake.addFolder(foreignName, { parents: [root?.id as string], createdTime: old }),
      e.fake.addFolder(randomUUID(), {
        parents: [root?.id as string],
        createdTime: old,
        appProperties: { sb_upload: randomUUID() },
      }),
      e.fake.addFolder("my notes", { parents: [root?.id as string], createdTime: old }),
      e.fake.addFile("song.mp3", "x", { parents: [root?.id as string], createdTime: old }),
    ];
    await e.uploads.janitor.run();
    expect(e.fake.files.get(orphan.id)?.trashed).toBe(true);
    expect(e.fake.files.get(fresh.id)?.trashed).toBe(false); // younger than the TTL: never touched
    for (const f of foreign) expect(e.fake.files.get(f.id)?.trashed, f.name).toBe(false);
    // A folder that merely has the staging name (no SoundBucket mark) is never swept at all.
    const rootRow = e.fake.files.get(root?.id as string);
    const mark = rootRow?.appProperties.sb_staging;
    delete rootRow?.appProperties.sb_staging;
    const o2 = randomUUID();
    const orphan2 = e.fake.addFolder(o2, {
      parents: [root?.id as string],
      createdTime: old,
      appProperties: { sb_upload: o2 },
    });
    await e.uploads.janitor.run();
    expect(e.fake.files.get(orphan2.id)?.trashed).toBe(false);
    if (rootRow && mark) rootRow.appProperties.sb_staging = mark;
    await e.uploads.janitor.run();
    expect(e.fake.files.get(orphan2.id)?.trashed).toBe(true);
    // Expiry of an open session discards its staging.
    const s2 = (await create(owner.cookie, libId, [{ name: "02 Two.mp3", body: a }])).json().upload;
    await put(owner.cookie, s2.id, s2.files[0].id, 1, a.subarray(0, CHUNK));
    e.opened.db
      .update(uploadsTable)
      .set({ expiresAt: Date.now() - 1000 })
      .where(eq(uploadsTable.id, s2.id))
      .run();
    await e.uploads.janitor.run();
    expect(
      e.opened.db.select().from(uploadsTable).where(eq(uploadsTable.id, s2.id)).get()?.status,
    ).toBe("expired");
    expect(driveFiles().find((f) => f.name === s2.id)?.trashed).toBe(true);
  });

  it("disconnecting ends open sessions and wipes their sealed session URIs", async () => {
    const { owner, libId, connectionId } = await setup();
    const a = pattern(600_000, 11);
    const s = (await create(owner.cookie, libId, [{ name: "01 One.mp3", body: a }])).json().upload;
    await put(owner.cookie, s.id, s.files[0].id, 1, a.subarray(0, CHUNK));
    const row = e.opened.db.select().from(uploadFiles).all()[0];
    // The URI is sealed at rest: an envelope, with nothing readable in it.
    expect(row?.remoteSessionEnc).toMatch(/^v1:/);
    expect(row?.remoteSessionEnc).not.toContain("upload_id");
    expect(row?.remoteSessionEnc).not.toContain("127.0.0.1");
    expect(
      (await e.api.delete(`/api/drive/connections/${connectionId}`, { cookie: owner.cookie }))
        .statusCode,
    ).toBe(200);
    expect(e.opened.db.select().from(uploadFiles).all()[0]?.remoteSessionEnc).toBeNull();
    expect(
      e.opened.db.select().from(uploadsTable).where(eq(uploadsTable.id, s.id)).get()?.status,
    ).toBe("aborted");
  });
});

describe("sharing and admin access", () => {
  it("the owner shares by exact username, listener only; admins see it as private with its owner", async () => {
    const { owner, libId } = await setup();
    const friend = await e.user("friend");
    const stranger = await e.user("stranger");
    const admin = await e.user("root", { admin: true });
    const url = `/api/libraries/${libId}/grants`;
    // Nobody else learns the library exists.
    expect((await e.api.get(url, { cookie: stranger.cookie })).statusCode).toBe(404);
    expect((await e.api.put(`${url}/friend`, {}, { cookie: stranger.cookie })).statusCode).toBe(
      404,
    );
    expect((await e.api.put(`${url}/nobody`, {}, { cookie: owner.cookie })).json().error.code).toBe(
      "user_not_found",
    );
    const ok = await e.api.put(`${url}/friend`, { canDownload: true }, { cookie: owner.cookie });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().grant).toMatchObject({
      role: "listener",
      canDownload: true,
      canUpload: false,
    });
    // can_upload needs the server opt-in.
    const up = await e.api.put(`${url}/friend`, { canUpload: true }, { cookie: owner.cookie });
    expect(up.json().error.code).toBe("drive_shared_uploads_disabled");
    expect(e.auditActions()).toContain("drive.share");
    // The grantee sees "shared by", the owner sees it is no longer private, the admin sees the owner.
    const theirs = (await e.api.get("/api/libraries", { cookie: friend.cookie })).json()
      .libraries[0];
    expect(theirs).toMatchObject({ sharedBy: "owner", owned: false, canUpload: false });
    expect(theirs.owner).toBeUndefined();
    const mine = (await e.api.get("/api/libraries", { cookie: owner.cookie })).json().libraries[0];
    expect(mine.private).toBe(false);
    const root = (await e.api.get("/api/libraries", { cookie: admin.cookie })).json().libraries[0];
    expect(root.owner).toMatchObject({ username: "owner" });
    // Revoking takes effect at once.
    const listed = (await e.api.get(url, { cookie: owner.cookie })).json().grants;
    expect(listed.map((g: { username: string }) => g.username)).toEqual(["friend"]);
    expect(
      (await e.api.delete(`${url}/${friend.account.id}`, { cookie: owner.cookie })).statusCode,
    ).toBe(200);
    expect((await e.api.get("/api/libraries", { cookie: friend.cookie })).json().libraries).toEqual(
      [],
    );
    expect(e.auditActions()).toContain("drive.unshare");
  });

  it("is rate limited (30 per hour per user)", async () => {
    const { owner, libId } = await setup();
    let last = 0;
    for (let i = 0; i < 31; i++) {
      last = (
        await e.api.put(`/api/libraries/${libId}/grants/ghost${i}`, {}, { cookie: owner.cookie })
      ).statusCode;
    }
    expect(last).toBe(429);
  });

  it("a grantee uploads only when the owner granted it AND the server allows shared uploads", async () => {
    for (const allow of [false, true]) {
      const { owner, libId } = await setup({ config: { allowSharedUploads: allow } });
      const friend = await e.user("friend");
      e.svc.libraries.setGrant({
        libraryId: libId,
        userId: friend.account.id,
        role: "listener",
        canUpload: true,
      });
      const r = await create(friend.cookie, libId, [{ name: "01.mp3", body: pattern(1000) }]);
      expect(r.statusCode).toBe(allow ? 201 : 403);
      void owner;
      if (!allow) await e.cleanup();
    }
  });
});

describe("the write guard and the session URI", () => {
  it("refuses delete, permissions, emptyTrash and anything outside the library, and counts it", async () => {
    const { libId, folder } = await setup();
    const g = e.drive.uploads?.guard;
    const outside = e.fake.addFolder("Elsewhere");
    const calls = [
      { op: "files.delete", libraryId: libId, fileId: "x" },
      { op: "permissions.create", libraryId: libId, fileId: folder.id },
      { op: "files.emptyTrash", libraryId: libId },
      { op: "drives.delete", libraryId: libId },
      { op: "files.create_folder", libraryId: libId, parentId: outside.id },
      { op: "files.resumable_start", libraryId: libId, parentId: folder.id }, // not a staging folder
      {
        op: "files.move",
        libraryId: libId,
        fileId: "x",
        addParent: folder.id,
        removeParent: outside.id,
      },
      { op: "files.trash", libraryId: libId, fileId: folder.id }, // the library root itself
    ];
    for (const c of calls) expect(() => g?.check(c)).toThrow(DriveWriteRefusedError);
    const refused = await e.driveMetrics.drive.writeRefused.get();
    expect(refused.values[0]?.value).toBe(calls.length);
    // The method set has no way to delete or share at all.
    const names = [
      ...Object.getOwnPropertyNames(Object.getPrototypeOf(e.drive.uploads?.writer)),
      ...Object.getOwnPropertyNames(DriveApi.prototype),
    ];
    // `listDrives` (read-only `drives.list`, the folder browser) is the one allowed `drives.*` call.
    for (const n of names.filter((x) => x !== "listDrives"))
      expect(n).not.toMatch(/delete|permission|emptyTrash|share|drives/i);
  });

  it("only an https Google upload URI of the right path with an upload_id is ever used", () => {
    const api = new DriveApi({ endpoints: PRODUCTION_ENDPOINTS } as unknown as GoogleClient);
    const ok =
      "https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=abc";
    expect(api.isSessionUri(ok)).toBe(true);
    for (const bad of [
      "http://www.googleapis.com/upload/drive/v3/files?upload_id=abc",
      "https://www.googleapis.com.evil.test/upload/drive/v3/files?upload_id=abc",
      "https://evilgoogleapis.com/upload/drive/v3/files?upload_id=abc",
      "https://127.0.0.1/upload/drive/v3/files?upload_id=abc",
      "https://www.googleapis.com/upload/drive/v3/files/other?upload_id=abc",
      "https://www.googleapis.com/upload/drive/v3/files",
      "https://www.googleapis.com:8443/upload/drive/v3/files?upload_id=abc",
      "not a url",
    ]) {
      expect(api.isSessionUri(bad)).toBe(false);
    }
  });

  it("no response, log or audit row carries a session URI or token", async () => {
    const { owner, libId } = await setup();
    const a = pattern(300_000, 12);
    const s = (await create(owner.cookie, libId, [{ name: "01 One.mp3", body: a }])).json().upload;
    const responses = [JSON.stringify(s)];
    for (let n = 1; n <= s.files[0].chunkCount; n++) {
      responses.push(
        (await put(owner.cookie, s.id, s.files[0].id, n, a.subarray((n - 1) * CHUNK, n * CHUNK)))
          .body,
      );
    }
    responses.push((await e.api.get(`/api/uploads/${s.id}`, { cookie: owner.cookie })).body);
    const sentinels = [
      ...e.fake.issuedSecrets,
      "upload_id=",
      "googleapis.com",
      e.fake.endpoints.driveUpload,
    ];
    const haystack = [
      ...responses,
      JSON.stringify(e.logs),
      JSON.stringify(e.opened.sqlite.prepare("SELECT * FROM audit_events").all()),
      await e.metrics.registry.metrics(),
    ].join("\n");
    for (const x of sentinels) expect(haystack).not.toContain(x);
  });
});

describe("review 6: what grantees see, rejection codes, folder spelling", () => {
  it("a grantee sees only whether uploading works, never the owner's connection state (finding 12)", async () => {
    const { owner, libId } = await setup({ scope: "read", config: { allowSharedUploads: true } });
    const friend = await e.user("friend");
    const admin = await e.user("root", { admin: true });
    e.svc.libraries.setGrant({
      libraryId: libId,
      userId: friend.account.id,
      role: "listener",
      canUpload: false,
    });
    const uploadsOf = async (cookie: string) =>
      (await e.api.get("/api/libraries", { cookie })).json().libraries[0].uploads;
    expect(await uploadsOf(owner.cookie)).toEqual({ available: false, reason: "drive_read_scope" });
    expect(await uploadsOf(admin.cookie)).toEqual({ available: false, reason: "drive_read_scope" });
    expect(await uploadsOf(friend.cookie)).toEqual({ available: false });
  });

  it("a revoked grant stops an open session with upload_forbidden, not quota_exceeded (finding 13)", async () => {
    const { libId } = await setup({ config: { allowSharedUploads: true } });
    const friend = await e.user("friend");
    e.svc.libraries.setGrant({
      libraryId: libId,
      userId: friend.account.id,
      role: "listener",
      canUpload: true,
    });
    const a = pattern(300_000, 3);
    const s = (await create(friend.cookie, libId, [{ name: "01 One.mp3", body: a }])).json().upload;
    await sendAll(friend.cookie, s, [a]);
    // Hold the commit at its probe so the grant can be revoked after `complete` was accepted.
    let open!: () => void;
    const gate = new Promise<void>((r) => {
      open = r;
    });
    e.setUploadProbe(async () => {
      await gate;
      return OK_PROBE as never;
    });
    const done = await e.app.inject({
      method: "POST",
      url: `/api/uploads/${s.id}/complete`,
      headers: { cookie: friend.cookie, origin: e.publicUrl as string },
    });
    expect(done.statusCode).toBe(202);
    e.svc.libraries.removeGrant(libId, friend.account.id);
    open();
    const files = await (async () => {
      for (let i = 0; i < 100; i++) {
        const rows = e.opened.db
          .select()
          .from(uploadFiles)
          .where(eq(uploadFiles.uploadId, s.id))
          .all();
        if (rows.every((r) => r.status === "rejected")) return rows;
        await new Promise((r) => setTimeout(r, 50));
      }
      return e.opened.db.select().from(uploadFiles).where(eq(uploadFiles.uploadId, s.id)).all();
    })();
    expect(files.map((f) => f.rejectCode)).toEqual(["upload_forbidden"]);
    expect(e.opened.db.select().from(uploadedObjects).all()).toHaveLength(0);
  });

  it("an existing folder's spelling wins over a differently cased or accented name (finding 17)", async () => {
    const { owner, libId, folder } = await setup();
    const existing = e.fake.addFolder("hómer", { parents: [folder.id] });
    // The library already knows the folder (the changes feed delivered it).
    await e.runtime.pollOnce(e.runtime.libraryRow(libId) as never, e.scans);
    await e.scans.idle();
    const a = pattern(300_000, 4);
    const s = (await create(owner.cookie, libId, [{ name: "01 One.mp3", body: a }])).json().upload;
    await sendAll(owner.cookie, s, [a]);
    await e.app.inject({
      method: "POST",
      url: `/api/uploads/${s.id}/complete`,
      headers: { cookie: owner.cookie, origin: e.publicUrl as string },
    });
    const fin = await settle(owner.cookie, s.id);
    expect(fin.status).toBe("complete");
    const authors = driveFiles().filter(
      (f) => f.parents.includes(folder.id) && !f.trashed && f.mimeType.endsWith("folder"),
    );
    expect(authors.map((f) => f.name).filter((n) => n !== ".soundbucket-incoming")).toEqual([
      "hómer",
    ]); // no sibling "Homer"
    expect(
      driveFiles().some((f) => f.parents.includes(existing.id) && f.name === "The Odyssey"),
    ).toBe(true);
  });
});

describe("sequential part maths", () => {
  it("next part, duplicates and out of order", () => {
    expect(nextPartOf(0, CHUNK)).toBe(1);
    expect(nextPartOf(CHUNK, CHUNK)).toBe(2);
    expect(nextPartOf(CHUNK + 1000, CHUNK)).toBe(2); // part 2 is partly there: still part 2
    expect(sequenceOf(2 * CHUNK, CHUNK, 1)).toEqual({ kind: "duplicate" });
    expect(sequenceOf(CHUNK + CHUNK / 2, CHUNK, 2)).toEqual({ kind: "next", skip: CHUNK / 2 });
    expect(() => sequenceOf(0, CHUNK, 3)).toThrowError();
  });

  it("skipBytes drops exactly the leading bytes across chunk boundaries", async () => {
    const t = skipBytes(5);
    const out: Buffer[] = [];
    t.on("data", (c: Buffer) => out.push(c));
    for (const part of [Buffer.from("abc"), Buffer.from("defgh"), Buffer.from("ij")]) t.write(part);
    t.end();
    await new Promise((r) => t.once("end", r));
    expect(Buffer.concat(out).toString()).toBe("fghij");
  });
});

beforeEach(() => {
  void driveSettings;
});
