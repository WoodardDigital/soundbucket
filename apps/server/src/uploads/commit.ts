/**
 * Complete: probe, place, copy, clean up (PHASE5-SPEC 5a.7). One background worker, one session at
 * a time. Every step checks the current state first, so a restart re-drives a session without
 * double counting quota or copying twice.
 */
import { createHash } from "node:crypto";
import { and, asc, eq, inArray, notInArray, sql } from "drizzle-orm";
import { immediate } from "../db/client.js";
import {
  type Library,
  libraries,
  type UploadFileStatus,
  uploadedObjects,
  uploadFiles,
  uploads,
  users,
} from "../db/schema.js";
import { extensionOf } from "../scan/keys.js";
import { normalizeTags } from "../scan/music-tags.js";
import { audioMagicOk } from "../scan/probe.js";
import { isNoSuchUpload, ReadOnlyViolationError } from "../storage/s3.js";
import type { Storage } from "../storage/storage.js";
import {
  DRIVE_BUCKET,
  driveOf,
  isDriveLibrary,
  libraryReadOnly,
  type UploadsRuntime,
} from "./context.js";
import type { Hints } from "./paths.js";
import {
  chunkCount,
  type Plan,
  type PlanFile,
  partLength,
  planBook,
  planMusic,
  planSermons,
  type UploadKind,
} from "./paths.js";
import { canUpload } from "./permissions.js";
import { checkCommit } from "./quota.js";
import { driveCleanup } from "./sessions.js";

/** Thrown by the `fault` hook to simulate a process crash: state is left exactly as it was. */
export class CrashError extends Error {}

type FileRow = typeof uploadFiles.$inferSelect;
const TERMINAL: UploadFileStatus[] = ["committed", "rejected", "cancelled", "expired"];

interface Probed {
  tags: PlanFile["tags"];
  rawTags: Record<string, string>;
}

const stableGroupId = (uploadId: string, folder: string) => {
  const h = createHash("sha1").update(`${uploadId}\u0000${folder}`).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
};

function isImage(b: Buffer): boolean {
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return true; // JPEG
  if (
    b.length >= 8 &&
    b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  ) {
    return true; // PNG
  }
  return (
    b.length >= 12 &&
    b.subarray(0, 4).toString("latin1") === "RIFF" &&
    b.subarray(8, 12).toString("latin1") === "WEBP"
  );
}

export function createCommitter(rt: UploadsRuntime) {
  const { db, now, logger, metrics } = rt;
  const queue: string[] = [];
  let running: Promise<void> | null = null;
  const runToUploads = new Map<string, Set<string>>();

  rt.scans.onRunFinished((run) => {
    const ids = runToUploads.get(run.id);
    if (!ids) return;
    runToUploads.delete(run.id);
    const state = run.status === "ok" ? "done" : "failed";
    for (const id of ids) {
      db.update(uploads)
        .set({ scanState: state, updatedAt: now() })
        .where(eq(uploads.id, id))
        .run();
    }
  });

  const setFile = (id: string, set: Partial<typeof uploadFiles.$inferInsert>) =>
    db
      .update(uploadFiles)
      .set({ ...set, updatedAt: now() })
      .where(eq(uploadFiles.id, id))
      .run();

  const libraryOf = (f: FileRow): Library | undefined => {
    const up = db.select().from(uploads).where(eq(uploads.id, f.uploadId)).get();
    return up ? db.select().from(libraries).where(eq(libraries.id, up.libraryId)).get() : undefined;
  };

  const reject = async (f: FileRow, code: string) => {
    if (f.bucket === DRIVE_BUCKET) {
      const lib = libraryOf(f);
      try {
        if (lib && rt.driveUploads) await rt.driveUploads.discardFile(lib, f);
      } catch (e) {
        logger.warn({ err: e instanceof Error ? e.message : String(e) }, "staging delete failed");
      }
      setFile(f.id, { status: "rejected", rejectCode: code, remoteSessionEnc: null });
      metrics.uploads.files.inc({ outcome: code });
      return;
    }
    const store = rt.registry.forBucket(f.bucket);
    try {
      if (f.s3UploadId) await store.abortMultipart(f.stagingKey, f.s3UploadId);
    } catch {
      // the janitor reaps it
    }
    try {
      await store.delete(f.stagingKey);
    } catch (e) {
      logger.warn({ err: e instanceof Error ? e.message : String(e) }, "staging delete failed");
    }
    setFile(f.id, { status: "rejected", rejectCode: code });
    metrics.uploads.files.inc({ outcome: code });
  };

  async function prepare(
    f: FileRow,
    kind: UploadKind,
    chunkBytes: number,
  ): Promise<Probed | { reject: string } | "cancelled"> {
    const store = rt.registry.forBucket(f.bucket);
    if (f.status === "pending") {
      setFile(f.id, { status: "cancelled" });
      return "cancelled";
    }
    if (f.status === "uploading") {
      const parts = f.s3UploadId ? await store.listParts(f.stagingKey, f.s3UploadId) : null;
      if (parts === null) {
        // Multipart already completed by an earlier (interrupted) run, or lost.
        const head = await store.head(f.stagingKey);
        if (!head) return { reject: "incomplete" };
      } else {
        const count = chunkCount(f.size, chunkBytes);
        const ok =
          parts.length === count &&
          parts.every(
            (p, i) => p.partNumber === i + 1 && p.size === partLength(f.size, chunkBytes, i + 1),
          );
        if (!ok) {
          if (f.s3UploadId)
            await store.abortMultipart(f.stagingKey, f.s3UploadId).catch(() => undefined);
          await store.delete(f.stagingKey).catch(() => undefined);
          setFile(f.id, { status: "cancelled" });
          return "cancelled";
        }
        try {
          await store.completeMultipart(
            f.stagingKey,
            f.s3UploadId as string,
            parts.map((p) => ({ partNumber: p.partNumber, etag: p.etag })),
          );
        } catch (e) {
          if (!isNoSuchUpload(e)) throw e;
          if (!(await store.head(f.stagingKey))) return { reject: "incomplete" };
        }
      }
      setFile(f.id, { status: "uploaded" });
      await rt.fault?.("after_complete_multipart");
    }
    const head = await store.head(f.stagingKey);
    if (!head) return { reject: "incomplete" };
    if (head.size !== f.size) return { reject: "size_mismatch" };
    setFile(f.id, { status: "verifying" });

    if (f.kind === "cover") {
      const obj = await store.getObject(f.stagingKey, { range: "bytes=0-15" });
      const chunks: Buffer[] = [];
      for await (const c of obj.body) chunks.push(Buffer.from(c as Uint8Array));
      return isImage(Buffer.concat(chunks)) ? { tags: null, rawTags: {} } : { reject: "not_image" };
    }
    // Bytes a user chose: the head must match the container the extension claims before ffprobe
    // is pointed at the object (which then also pins the demuxer from the same extension).
    const ext = extensionOf(f.name);
    const headObj = await store.getObject(f.stagingKey, { range: "bytes=0-15" });
    const headChunks: Buffer[] = [];
    for await (const c of headObj.body) headChunks.push(Buffer.from(c as Uint8Array));
    if (!audioMagicOk(ext, Buffer.concat(headChunks))) return { reject: "probe_failed" };
    const url = await store.presignGet(f.stagingKey, 900);
    const out = await rt.probe(url, ext);
    if (!out.ok) return { reject: "probe_failed" };
    const r = out.result;
    if (!r.codec || !r.durationMs || r.durationMs <= 0) return { reject: "not_audio" };
    if (kind === "music" && r.codec.toLowerCase() === "alac") return { reject: "unplayable_codec" };
    return { tags: normalizeTags(r.tags), rawTags: r.tags };
  }

  /**
   * Drive twin of `prepare` (PHASE6-SPEC 6a.10 Complete, steps 1 and 2): resolve the finished staged file,
   * verify its size, and probe it through the loopback proxy (never a Google URL).
   */
  async function prepareDrive(
    f: FileRow,
    kind: UploadKind,
    lib: Library,
  ): Promise<Probed | { reject: string } | "cancelled"> {
    const du = driveOf(rt);
    if (f.status === "pending") {
      setFile(f.id, { status: "cancelled" });
      return "cancelled";
    }
    if (f.status === "uploading") {
      if (!(await du.finishFile(lib, f))) {
        await du.discardFile(
          lib,
          db.select().from(uploadFiles).where(eq(uploadFiles.id, f.id)).get() as FileRow,
        );
        setFile(f.id, { status: "cancelled", remoteSessionEnc: null });
        return "cancelled";
      }
      setFile(f.id, { status: "uploaded" });
      await rt.fault?.("after_complete_multipart");
    }
    const info = await du.stat(lib, f);
    if (!info || info.trashed) return { reject: "incomplete" };
    if (info.size !== f.size) return { reject: "size_mismatch" };
    setFile(f.id, { status: "verifying" });
    const access = du.stagedAccess(lib, f, info);
    try {
      const headObj = await access.storage.getObject(access.key, { range: "bytes=0-15" });
      const headChunks: Buffer[] = [];
      for await (const c of headObj.body) headChunks.push(Buffer.from(c as Uint8Array));
      const head = Buffer.concat(headChunks);
      if (f.kind === "cover")
        return isImage(head) ? { tags: null, rawTags: {} } : { reject: "not_image" };
      const ext = extensionOf(f.name);
      if (!audioMagicOk(ext, head)) return { reject: "probe_failed" };
      const input = await access.storage.probeInput(access.key, 900);
      let out: Awaited<ReturnType<typeof rt.probe>>;
      try {
        out = await rt.probe(input.url, ext);
      } finally {
        input.release();
      }
      if (!out.ok) return { reject: "probe_failed" };
      const r = out.result;
      if (!r.codec || !r.durationMs || r.durationMs <= 0) return { reject: "not_audio" };
      if (kind === "music" && r.codec.toLowerCase() === "alac")
        return { reject: "unplayable_codec" };
      return { tags: normalizeTags(r.tags), rawTags: r.tags };
    } finally {
      access.release();
    }
  }

  async function lookupFor(lib: Library, bucket: string) {
    const store: Pick<Storage, "listPrefixes"> =
      bucket === DRIVE_BUCKET ? driveOf(rt).storageFor(lib.id) : rt.registry.forBucket(bucket);
    const cache = new Map<string, string[]>();
    return async (parentRel: string): Promise<string[]> => {
      const hit = cache.get(parentRel);
      if (hit) return hit;
      const base = `${lib.prefix}${parentRel}`;
      const names = (await store.listPrefixes(base))
        .map((p) => p.slice(base.length).replace(/\/$/, ""))
        .filter(Boolean);
      cache.set(parentRel, names);
      return names;
    };
  }

  async function processSession(id: string): Promise<void> {
    const row = db.select().from(uploads).where(eq(uploads.id, id)).get();
    if (row?.status !== "completing") return;
    const lib = db.select().from(libraries).where(eq(libraries.id, row.libraryId)).get();
    if (!lib) return;
    const drive = isDriveLibrary(lib);
    // Read-only storage: leave the session `completing`; a later start in write mode finishes it.
    // (`SB_S3_READ_ONLY` describes the bucket; a Drive session is governed by `SB_DRIVE_READ_ONLY`.)
    if (drive ? rt.config.drive.readOnly : libraryReadOnly(rt, lib)) return;
    // A sermon library takes the book machinery (audio files, one book row) with sermon placement.
    const kind = (lib.kind === "sermon" ? "book" : lib.kind) as UploadKind;
    const files = () =>
      db
        .select()
        .from(uploadFiles)
        .where(eq(uploadFiles.uploadId, id))
        .orderBy(asc(uploadFiles.idx))
        .all();

    // A re-driven session may have committed files whose staging delete never happened (step 7).
    for (const f of files()) {
      if (f.status !== "committed" || drive) continue; // a Drive file was moved out of staging
      await rt.registry
        .forBucket(f.bucket)
        .delete(f.stagingKey)
        .catch(() => undefined);
    }

    // Phase A: finish multiparts, verify, probe.
    const probed = new Map<string, Probed>();
    for (const f of files()) {
      if (TERMINAL.includes(f.status)) continue;
      const t0 = now();
      try {
        const res = drive
          ? await prepareDrive(f, kind, lib)
          : await prepare(f, kind, row.chunkBytes);
        if (res === "cancelled") continue;
        if ("reject" in res) await reject(f, res.reject);
        else probed.set(f.id, res);
      } catch (e) {
        if (e instanceof CrashError || e instanceof ReadOnlyViolationError) throw e;
        logger.warn(
          { err: e instanceof Error ? e.message : String(e) },
          "upload probe step failed",
        );
        await reject(f, "storage_error");
      }
      metrics.uploads.commitDuration.observe((now() - t0) / 1000);
    }

    // Phase B: place every surviving file (the whole batch is known first), then publish.
    const live = files().filter((f) => f.status === "verifying");
    const planFiles: PlanFile[] = live.map((f) => ({
      index: f.idx,
      name: f.name,
      kind: f.kind,
      tags: probed.get(f.id)?.tags ?? null,
      rawTags: probed.get(f.id)?.rawTags ?? {},
    }));
    const bucket = live[0]?.bucket;
    let plan: Plan = { placements: [], rejections: [] };
    const hints = JSON.parse(row.hintsJson) as Hints;
    const needsPlan = live.filter((f) => !f.finalKey);
    if (live.length > 0 && bucket && needsPlan.length > 0) {
      try {
        const lookup = await lookupFor(lib, bucket);
        // Files already placed by an interrupted run keep their recorded key; the plan covers the rest.
        const input = planFiles.filter((p) => needsPlan.some((f) => f.idx === p.index));
        const prefixBytes = Buffer.byteLength(lib.prefix, "utf8");
        plan =
          kind === "book"
            ? lib.kind === "sermon"
              ? await planSermons(input, hints, lookup, prefixBytes)
              : await planBook(input, hints, lookup, prefixBytes)
            : await planMusic(input, hints, lookup, prefixBytes);
      } catch (e) {
        if (e instanceof CrashError || e instanceof ReadOnlyViolationError) throw e;
        logger.warn({ err: e instanceof Error ? e.message : String(e) }, "upload placement failed");
        for (const f of needsPlan) await reject(f, "storage_error");
        plan = { placements: [], rejections: [] };
      }
    }
    for (const r of plan.rejections) {
      const f = live.find((x) => x.idx === r.index);
      if (f) await reject(f, r.code);
    }

    for (const f of live) {
      const fresh = db.select().from(uploadFiles).where(eq(uploadFiles.id, f.id)).get() as FileRow;
      if (fresh.status !== "verifying") continue;
      const placed = plan.placements.find((p) => p.index === f.idx);
      const rel = fresh.finalKey ? fresh.finalKey.slice(lib.prefix.length) : placed?.rel;
      if (!rel) continue; // rejected by placement above
      const folder = rel.slice(0, rel.lastIndexOf("/") + 1);
      try {
        if (drive) await publishDrive(fresh, lib, rel, folder, row.id);
        else await publish(fresh, lib, rel, folder, row.id);
      } catch (e) {
        if (e instanceof CrashError || e instanceof ReadOnlyViolationError) throw e;
        logger.warn({ err: e instanceof Error ? e.message : String(e) }, "upload publish failed");
        await reject(fresh, "storage_error");
      }
    }
    await finish(id, lib);
  }

  async function publish(f: FileRow, lib: Library, rel: string, folder: string, uploadId: string) {
    const t0 = now();
    const store = rt.registry.forBucket(f.bucket);
    const finalKey = `${lib.prefix}${rel}`;
    const owner = db.select().from(uploads).where(eq(uploads.id, uploadId)).get();
    if (!owner) return;
    await rt.folderMutex.run(`${lib.id}\u0000${folder}`, async () => {
      await rt.userMutex.run(owner.userId, async () => {
        const existing = await store.head(finalKey);
        const resumed = f.finalKey === finalKey && f.groupId !== null;
        let alreadyThere = false;
        if (existing) {
          if (resumed && existing.size === f.size) alreadyThere = true;
          else {
            await reject(f, "destination_exists");
            return;
          }
        }
        const user = db.select().from(users).where(eq(users.id, owner.userId)).get();
        if (!user || user.disabledAt !== null) {
          await reject(f, "quota_exceeded");
          return;
        }
        // The right to upload is re-checked at commit: a revoked grant stops an open session.
        const grant = user.isAdmin ? null : rt.auth.libraries.getGrant(lib.id, user.id);
        const decision = canUpload(
          { isAdmin: user.isAdmin, disabled: false },
          lib,
          user.isAdmin || grant !== undefined,
          grant ?? null,
        );
        if (!decision.ok) {
          await reject(f, "quota_exceeded");
          return;
        }
        const groupId = stableGroupId(uploadId, folder);
        const counted = db
          .select()
          .from(uploadedObjects)
          .where(and(eq(uploadedObjects.libraryId, lib.id), eq(uploadedObjects.key, finalKey)))
          .get();
        const alreadyLedgered =
          counted && counted.deletedAt === null && counted.size === f.size && resumed;
        if (!alreadyLedgered && !checkCommit(db, user, f.size)) {
          metrics.uploads.quotaRefusals.inc({ when: "commit" });
          await reject(f, "quota_exceeded");
          return;
        }
        if (!alreadyThere) {
          setFile(f.id, { finalKey, groupId });
          await rt.fault?.("before_copy");
          try {
            await store.copyObject(f.stagingKey, finalKey);
          } catch (e) {
            if (e instanceof CrashError || e instanceof ReadOnlyViolationError) throw e;
            // The copy may have completed server-side before the response failed. The pre-copy HEAD
            // said the key was absent, so an object of the declared size here is ours: keep going.
            const made = await store.head(finalKey).catch(() => null);
            if (!made || made.size !== f.size) throw e;
            logger.warn(
              { err: e instanceof Error ? e.message : String(e) },
              "copy reported an error but the object exists; continuing",
            );
          }
          await rt.fault?.("after_copy");
        }
        immediate(db, (tx) => {
          const t = now();
          tx.insert(uploadedObjects)
            .values({
              id: crypto.randomUUID(),
              userId: owner.userId,
              libraryId: lib.id,
              groupId,
              key: finalKey,
              size: f.size,
              kind: f.kind,
              createdAt: t,
              bucket: f.bucket,
            })
            .onConflictDoUpdate({
              target: [uploadedObjects.libraryId, uploadedObjects.key],
              set: {
                bucket: f.bucket,
                userId: owner.userId,
                groupId,
                size: f.size,
                kind: f.kind,
                createdAt: t,
                deletedAt: null,
                deletedReason: null,
              },
            })
            .run();
          tx.update(uploadFiles)
            .set({ status: "committed", finalKey, groupId, updatedAt: t })
            .where(eq(uploadFiles.id, f.id))
            .run();
        });
        await rt.fault?.("after_ledger");
      });
    });
    const cur = db.select().from(uploadFiles).where(eq(uploadFiles.id, f.id)).get();
    if (cur?.status !== "committed") return;
    try {
      await store.delete(f.stagingKey);
    } catch (e) {
      logger.warn(
        { err: e instanceof Error ? e.message : String(e) },
        "staging delete failed; the janitor retries",
      );
    }
    metrics.uploads.files.inc({ outcome: "committed" });
    metrics.uploads.commitDuration.observe((now() - t0) / 1000);
  }

  /**
   * Drive twin of `publish` (6a.10 steps 3 to 7): resolve the folders, refuse a name clash, then one
   * metadata-only move out of staging. Each step is idempotent: a file already at the destination (a
   * restart after the move) is not moved again. No quota is checked and the ledger row does not count.
   */
  async function publishDrive(
    f: FileRow,
    lib: Library,
    rel: string,
    folder: string,
    uploadId: string,
  ) {
    const t0 = now();
    const du = driveOf(rt);
    const finalKey = `${lib.prefix}${rel}`;
    const owner = db.select().from(uploads).where(eq(uploads.id, uploadId)).get();
    if (!owner) return;
    await rt.folderMutex.run(`${lib.id}\u0000${folder}`, async () => {
      const cur = db.select().from(uploadFiles).where(eq(uploadFiles.id, f.id)).get() as FileRow;
      const dest = await du.destination(lib, rel);
      let alreadyThere = false;
      if (dest.existingId) {
        if (dest.existingId === cur.remoteId) alreadyThere = true;
        else {
          await reject(f, "destination_exists");
          return;
        }
      }
      const user = db.select().from(users).where(eq(users.id, owner.userId)).get();
      if (!user || user.disabledAt !== null) {
        await reject(f, "upload_forbidden");
        return;
      }
      // The right to upload is re-checked at commit: a revoked grant stops an open session.
      const grant = user.isAdmin ? null : rt.auth.libraries.getGrant(lib.id, user.id);
      const decision = canUpload(
        { isAdmin: user.isAdmin, disabled: false },
        lib,
        user.isAdmin || grant !== undefined,
        grant ?? null,
      );
      if (!decision.ok || !du.mayUpload(lib, user, grant ?? null)) {
        await reject(f, "upload_forbidden");
        return;
      }
      const groupId = stableGroupId(uploadId, folder);
      if (!alreadyThere) {
        setFile(f.id, { finalKey, groupId });
        await rt.fault?.("before_copy");
        try {
          await du.publish(lib, cur, dest);
        } catch (e) {
          if (e instanceof CrashError) throw e;
          // The move may have happened before the reply was lost: an object at the destination that is
          // our staged file means the publish is done.
          const again = await du.destination(lib, rel).catch(() => null);
          if (!again || again.existingId !== cur.remoteId) throw e;
          logger.warn(
            { err: e instanceof Error ? e.message : String(e) },
            "move reported an error but the file is in place; continuing",
          );
        }
        await rt.fault?.("after_copy");
      }
      immediate(db, (tx) => {
        const t = now();
        tx.insert(uploadedObjects)
          .values({
            id: crypto.randomUUID(),
            userId: owner.userId,
            libraryId: lib.id,
            groupId,
            key: finalKey,
            size: f.size,
            kind: f.kind,
            createdAt: t,
            bucket: null,
            remoteId: cur.remoteId,
            countsTowardQuota: false,
          })
          .onConflictDoUpdate({
            target: [uploadedObjects.libraryId, uploadedObjects.key],
            set: {
              bucket: null,
              userId: owner.userId,
              groupId,
              size: f.size,
              kind: f.kind,
              createdAt: t,
              remoteId: cur.remoteId,
              countsTowardQuota: false,
              deletedAt: null,
              deletedReason: null,
            },
          })
          .run();
        tx.update(uploadFiles)
          .set({ status: "committed", finalKey, groupId, updatedAt: t })
          .where(eq(uploadFiles.id, f.id))
          .run();
      });
      await rt.fault?.("after_ledger");
    });
    const done = db.select().from(uploadFiles).where(eq(uploadFiles.id, f.id)).get();
    if (done?.status !== "committed") return;
    metrics.uploads.files.inc({ outcome: "committed" });
    metrics.uploads.commitDuration.observe((now() - t0) / 1000);
  }

  async function finish(id: string, lib: Library) {
    const fs = db.select().from(uploadFiles).where(eq(uploadFiles.uploadId, id)).all();
    const committed = fs.filter((f) => f.status === "committed");
    const status =
      committed.length === 0 ? "failed" : committed.length === fs.length ? "complete" : "partial";
    const folders = [
      ...new Set(
        committed
          .filter((f) => f.finalKey)
          .map((f) => {
            const rel = (f.finalKey as string).slice(lib.prefix.length);
            return rel.slice(0, rel.lastIndexOf("/") + 1);
          }),
      ),
    ];
    db.update(uploads)
      .set({
        status,
        completedAt: now(),
        updatedAt: now(),
        scanState: folders.length > 0 ? "pending" : null,
      })
      .where(eq(uploads.id, id))
      .run();
    metrics.uploads.sessions.inc({ outcome: status });
    await driveCleanup(rt, id); // trash the session's (now empty) Drive staging folder; the janitor retries
    const owner = db.select().from(uploads).where(eq(uploads.id, id)).get();
    rt.auth.audit.append({
      action: "upload.complete",
      actorUserId: owner?.userId ?? null,
      details: {
        libraryId: lib.id,
        files: committed.length,
        bytes: committed.reduce((n, f) => n + f.size, 0),
        outcome: status,
      },
    });
    if (folders.length > 0) startScan(id, lib, folders);
  }

  function startScan(uploadId: string, lib: Library, folders: string[]) {
    try {
      const { runId } = rt.scans.startScoped(lib, folders, { trigger: "upload" });
      const set = runToUploads.get(runId) ?? new Set<string>();
      set.add(uploadId);
      runToUploads.set(runId, set);
      db.update(uploads).set({ scanState: "running" }).where(eq(uploads.id, uploadId)).run();
    } catch (e) {
      logger.warn(
        { err: e instanceof Error ? e.message : String(e) },
        "targeted scan could not start",
      );
      db.update(uploads).set({ scanState: "failed" }).where(eq(uploads.id, uploadId)).run();
    }
  }

  /**
   * An unexpected error stopped a session's commit: end it as `failed` and release its files, or it
   * would hold quota and a session slot until the next restart and could not be aborted.
   */
  function failSession(id: string, e: unknown) {
    try {
      const t = now();
      db.update(uploadFiles)
        .set({ status: "rejected", rejectCode: "storage_error", updatedAt: t })
        .where(and(eq(uploadFiles.uploadId, id), notInArray(uploadFiles.status, TERMINAL)))
        .run();
      db.update(uploads)
        .set({
          status: "failed",
          error: (e instanceof Error ? e.message : String(e)).slice(0, 300),
          completedAt: t,
          updatedAt: t,
        })
        .where(and(eq(uploads.id, id), eq(uploads.status, "completing")))
        .run();
      metrics.uploads.sessions.inc({ outcome: "failed" });
    } catch (err2) {
      logger.error(
        { err: err2 instanceof Error ? err2.message : String(err2) },
        "could not mark a stopped upload session failed",
      );
    }
  }

  const pump = () => {
    if (running) return;
    running = (async () => {
      while (queue.length > 0) {
        const id = queue.shift() as string;
        try {
          await processSession(id);
        } catch (e) {
          logger.error(
            { err: e instanceof Error ? e.message : String(e) },
            "upload commit stopped",
          );
          // A simulated crash and read-only storage leave the session `completing` on purpose.
          if (!(e instanceof CrashError) && !(e instanceof ReadOnlyViolationError)) {
            failSession(id, e);
          }
        }
      }
    })().finally(() => {
      running = null;
    });
  };

  return {
    enqueue(id: string) {
      // Read-only S3 leaves S3 sessions `completing` (processSession returns early); Drive sessions
      // answer to `SB_DRIVE_READ_ONLY` instead, so they are queued either way.
      if (!queue.includes(id)) queue.push(id);
      pump();
    },
    /** Re-queue sessions left `completing`, and re-run scans of finished sessions that never ended theirs. */
    recover(): number {
      const completing = db
        .select({ id: uploads.id, libraryId: uploads.libraryId })
        .from(uploads)
        .where(eq(uploads.status, "completing"))
        .all();
      const rows = completing.filter((r) => {
        const l = db.select().from(libraries).where(eq(libraries.id, r.libraryId)).get();
        return !l || !libraryReadOnly(rt, l);
      });
      for (const r of rows) this.enqueue(r.id);
      const unscanned = db
        .select()
        .from(uploads)
        .where(
          and(
            inArray(uploads.status, ["complete", "partial"]),
            inArray(uploads.scanState, ["pending", "running"]),
          ),
        )
        .all();
      for (const u of unscanned) {
        const lib = db.select().from(libraries).where(eq(libraries.id, u.libraryId)).get();
        if (!lib || libraryReadOnly(rt, lib)) continue;
        const folders = db
          .select({ k: uploadFiles.finalKey })
          .from(uploadFiles)
          .where(and(eq(uploadFiles.uploadId, u.id), eq(uploadFiles.status, "committed")))
          .all()
          .map((r) => (r.k as string).slice(lib.prefix.length))
          .map((rel) => rel.slice(0, rel.lastIndexOf("/") + 1));
        startScan(u.id, lib, [...new Set(folders)]);
      }
      return rows.length;
    },
    idle: async () => {
      while (running) await running;
    },
    /** For tests: how many ledger bytes a session committed. */
    committedBytes(id: string): number {
      return (
        db.get<{ n: number }>(
          sql`SELECT COALESCE(SUM(size),0) AS n FROM upload_files WHERE upload_id = ${id} AND status = 'committed'`,
        )?.n ?? 0
      );
    },
  };
}

export type Committer = ReturnType<typeof createCommitter>;
