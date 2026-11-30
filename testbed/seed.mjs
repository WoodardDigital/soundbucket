// Test-bed seeder: generates tagged audio fixtures with ffmpeg (cached in .state/fixtures), uploads them
// to the bed's MinIO, creates users, libraries and grants through the server CLI and API, scans, and adds
// podcasts, playlists, likes and progress. Idempotent: everything is looked up before it is created,
// and re-uploading identical objects leaves the next scan with nothing to do.
//
// Run through `node testbed/run.mjs up`; `node testbed/seed.mjs` re-seeds a running bed.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, relative, sep } from "node:path";
import {
  Api,
  CA_FILE,
  CREDENTIALS_FILE,
  loadCatalog,
  login,
  ROOT,
  readJson,
  SETTINGS_FILE,
  STATE_DIR,
  serverCli,
  urls,
  waitFor,
  withTotp,
  writeJson,
} from "./lib.mjs";

const SEED_VERSION = 3;
const FIXTURES = join(STATE_DIR, "fixtures");
const BUCKET = "soundbucket-media";

export const LIBRARIES = {
  books: { name: "Audiobooks", kind: "book", prefix: "Audiobooks/" },
  music: { name: "Music", kind: "music", prefix: "Music/" },
  podcasts: { name: "Podcasts", kind: "podcast", prefix: "Podcasts/" },
};

export const USERS = {
  admin: { username: "admin", password: "testbed-admin-pass-1", isAdmin: true },
  member: { username: "alice", password: "testbed-alice-pass-1", isAdmin: false },
  member2: { username: "bob", password: "testbed-bob-pass-1", isAdmin: false },
  /** A second admin with two-factor on (MCP admin scopes need it; TOTP login tests use it). */
  ops: { username: "ops", password: "testbed-ops-pass-1", isAdmin: true },
};

// ------------------------------------------------------------------------------------------ fixtures

function ff(args) {
  const r = spawnSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", ...args], {
    encoding: "utf8",
  });
  if (r.status !== 0) throw new Error(`ffmpeg ${args.join(" ")}\n${r.stderr}`);
}

const safe = (s) => s.replace(/[/\\:*?"<>|]/g, "_");
const pad = (n) => String(n).padStart(2, "0");

function cover(path, color) {
  ff([
    "-f",
    "lavfi",
    "-i",
    `color=c=${color}:s=400x400,drawgrid=w=50:h=50:t=4:c=white@0.5`,
    "-frames:v",
    "1",
    "-q:v",
    "4",
    path,
  ]);
}

/** One mp3 with ID3v2.3 tags (the TXXX MusicBrainz frames are what the scanner reads). */
function mp3(path, { seconds, freq, tags, coverPath }) {
  const meta = Object.entries(tags)
    .filter(([, v]) => v !== undefined && v !== null && v !== "")
    .flatMap(([k, v]) => ["-metadata", `${k}=${v}`]);
  const inputs = ["-f", "lavfi", "-i", `sine=frequency=${freq}:duration=${seconds}`];
  const maps = coverPath
    ? [
        "-i",
        coverPath,
        "-map",
        "0:a",
        "-map",
        "1:v",
        "-c:v",
        "mjpeg",
        "-disposition:v",
        "attached_pic",
        "-metadata:s:v",
        "comment=Cover (front)",
      ]
    : [];
  ff([
    ...inputs,
    ...maps,
    "-c:a",
    "libmp3lame",
    "-b:a",
    "48k",
    "-ac",
    "1",
    "-id3v2_version",
    "3",
    ...meta,
    path,
  ]);
}

function m4b(path, { seconds, tags, chapters }) {
  const lines = [";FFMETADATA1"];
  for (const [k, v] of Object.entries(tags))
    lines.push(`${k}=${String(v).replace(/[=;#\\\n]/g, "\\$&")}`);
  chapters.forEach((c, i) => {
    const end = chapters[i + 1]?.startMs ?? seconds * 1000;
    lines.push(
      "[CHAPTER]",
      "TIMEBASE=1/1000",
      `START=${c.startMs}`,
      `END=${end}`,
      `title=${c.title}`,
    );
  });
  const metaFile = `${path}.ffmeta`;
  writeFileSync(metaFile, `${lines.join("\n")}\n`);
  ff([
    "-f",
    "lavfi",
    "-i",
    `sine=frequency=330:duration=${seconds}`,
    "-i",
    metaFile,
    "-map",
    "0:a",
    "-map_metadata",
    "1",
    "-map_chapters",
    "1",
    "-c:a",
    "aac",
    "-b:a",
    "48k",
    "-ac",
    "1",
    "-movflags",
    "+use_metadata_tags",
    "-f",
    "mp4",
    path,
  ]);
  rmSync(metaFile);
}

/** Release-group and release MBIDs (the catalog schema names them `mbid` and `releaseMbid`). */
export function albumIds(a) {
  return {
    releaseGroup: a.releaseGroupMbid ?? a.mbid,
    release: a.releaseMbid ?? (a.releaseGroupMbid ? a.mbid : null),
  };
}

/**
 * The fixture plan: every seeded catalog album, plus extra content the catalog does not hold (a
 * compilation, a multi-disc album, an m4b with chapters and a multi-file mp3 audiobook). Returns the
 * planned keys and facts the tests rely on (also written to .state/fixtures/manifest.json).
 */
export function planFixtures(catalog) {
  const artists = new Map(catalog.artists.map((a) => [a.mbid, a]));
  const seeded = catalog.albums.filter((a) => a.state === "seeded");
  const facts = { albums: [], books: [] };
  const files = []; // { key, make(path) }
  let freq = 220;
  seeded.forEach((album, ai) => {
    const artist = artists.get(album.artistMbid);
    const ids = albumIds(album);
    // Album 0: embedded cover; album 1: folder.jpg; others: none (art from the Cover Art Archive fake).
    const coverMode = ai === 0 ? "embedded" : ai === 1 ? "folder" : "none";
    // The last seeded album has no year and no genre tag, so MusicBrainz enrichment has something to fill.
    const bare = ai === seeded.length - 1 && seeded.length > 1;
    const folder = `Music/${safe(artist.name)}/${safe(album.title)}${bare ? "" : ` (${album.year})`}`;
    const coverPath = join(FIXTURES, "covers", `album-${ai}.jpg`);
    if (coverMode !== "none") {
      files.push({ key: null, make: () => cover(coverPath, ["teal", "orange"][ai]) });
    }
    if (coverMode === "folder") {
      files.push({
        key: `${folder}/folder.jpg`,
        make: (p) => writeFileSync(p, readFileSync(coverPath)),
      });
    }
    album.tracks.forEach((t, ti) => {
      const f = freq;
      freq += 20;
      files.push({
        key: `${folder}/${pad(ti + 1)} - ${safe(t.title)}.mp3`,
        make: (p) =>
          mp3(p, {
            seconds: t.seconds,
            freq: f,
            coverPath: coverMode === "embedded" ? coverPath : null,
            tags: {
              title: t.title,
              artist: artist.name,
              album_artist: artist.name,
              album: album.title,
              track: `${ti + 1}/${album.tracks.length}`,
              date: bare ? null : album.year,
              // No genre tag: MusicBrainz genres only go to tracks without tag genres.
              "MusicBrainz Album Id": ids.release,
              "MusicBrainz Release Group Id": ids.releaseGroup,
              "MusicBrainz Artist Id": artist.mbid,
              "MusicBrainz Album Artist Id": artist.mbid,
            },
          }),
      });
    });
    facts.albums.push({
      title: album.title,
      artist: artist.name,
      year: album.year,
      tracks: album.tracks.length,
      releaseGroup: ids.releaseGroup,
      cover: coverMode,
      bare,
      mbGenres: album.genres ?? [],
    });
  });

  // A compilation (Various Artists) across the catalog's artists.
  const arts = catalog.artists;
  const comp = { title: "Testbed Compilation Vol. 1", tracks: 3 };
  for (let i = 0; i < comp.tracks; i++) {
    const a = arts[i % arts.length];
    const f = freq;
    freq += 20;
    files.push({
      key: `Music/Various Artists/${comp.title}/${pad(i + 1)} - Compiled ${i + 1}.mp3`,
      make: (p) =>
        mp3(p, {
          seconds: 5,
          freq: f,
          tags: {
            title: `Compiled ${i + 1}`,
            artist: a.name,
            album_artist: "Various Artists",
            album: comp.title,
            track: `${i + 1}/${comp.tracks}`,
            date: 2022,
            genre: "Compilation",
            compilation: 1,
          },
        }),
    });
  }
  facts.albums.push({ title: comp.title, artist: "Various Artists", compilation: true, tracks: 3 });

  // A two-disc album in CD1/CD2 folders.
  const md = { title: "Double Feature", artist: arts[arts.length - 1].name };
  for (const disc of [1, 2]) {
    for (let n = 1; n <= 2; n++) {
      const f = freq;
      freq += 20;
      files.push({
        key: `Music/${safe(md.artist)}/${md.title} (2019)/CD${disc}/${pad(n)} - Disc ${disc} Part ${n}.mp3`,
        make: (p) =>
          mp3(p, {
            seconds: 5,
            freq: f,
            tags: {
              title: `Disc ${disc} Part ${n}`,
              artist: md.artist,
              album_artist: md.artist,
              album: md.title,
              track: `${n}/2`,
              disc: `${disc}/2`,
              date: 2019,
              genre: "Rock",
            },
          }),
      });
    }
  }
  facts.albums.push({ title: md.title, artist: md.artist, discs: 2, tracks: 4 });

  // Audiobooks: the first catalog book as an m4b with chapters (ASIN tag for Audnexus), the second (or
  // an invented one) as a multi-file mp3 book.
  const [b1, b2] = catalog.audiobooks;
  if (b1) {
    files.push({
      key: `Audiobooks/${safe(b1.author)}/${safe(b1.title)}/${safe(b1.title)}.m4b`,
      make: (p) =>
        m4b(p, {
          seconds: b1.seconds,
          chapters: b1.chapters,
          tags: {
            title: b1.title,
            album: b1.title,
            artist: b1.author,
            album_artist: b1.author,
            // No narrator, description, series or year: Audnexus fills them by ASIN.
            genre: "Audiobook",
            asin: b1.asin,
          },
        }),
    });
    facts.books.push({
      title: b1.title,
      author: b1.author,
      asin: b1.asin,
      chapters: b1.chapters.length,
      format: "m4b",
    });
  }
  const mb = b2 ?? {
    title: "Notes From the Bed",
    author: "Ada Testwright",
    narrator: "Neil Reader",
    seconds: 20,
  };
  const parts = 3;
  for (let i = 1; i <= parts; i++) {
    files.push({
      key: `Audiobooks/${safe(mb.author)}/${safe(mb.title)}/${pad(i)} - Part ${i}.mp3`,
      make: (p) =>
        mp3(p, {
          seconds: Math.max(5, Math.round((mb.seconds ?? 15) / parts)),
          freq: 500 + i * 30,
          tags: {
            title: `Part ${i}`,
            album: mb.title,
            artist: mb.author,
            album_artist: mb.author,
            track: `${i}/${parts}`,
            genre: "Audiobook",
            asin: b2?.asin,
          },
        }),
    });
  }
  facts.books.push({
    title: mb.title,
    author: mb.author,
    asin: b2?.asin ?? null,
    files: parts,
    format: "mp3",
  });
  return { files, facts };
}

function buildFixtures(catalog) {
  const hash = createHash("sha256")
    .update(JSON.stringify({ SEED_VERSION, catalog, code: planFixtures.toString() }))
    .digest("hex")
    .slice(0, 16);
  const stamp = join(FIXTURES, ".hash");
  const plan = planFixtures(catalog);
  if (existsSync(stamp) && readFileSync(stamp, "utf8") === hash) return plan;
  console.log("seed: generating fixtures with ffmpeg…");
  rmSync(FIXTURES, { recursive: true, force: true });
  mkdirSync(join(FIXTURES, "covers"), { recursive: true });
  for (const f of plan.files) {
    if (!f.key) {
      f.make();
      continue;
    }
    const p = join(FIXTURES, "media", ...f.key.split("/"));
    mkdirSync(join(p, ".."), { recursive: true });
    f.make(p);
  }
  writeFileSync(join(FIXTURES, "manifest.json"), `${JSON.stringify(plan.facts, null, 2)}\n`);
  writeFileSync(stamp, hash);
  return plan;
}

function* walk(dir) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) yield* walk(p);
    else yield p;
  }
}

async function uploadFixtures(minioUrl) {
  const require = createRequire(join(ROOT, "apps/server/package.json"));
  const { S3Client, PutObjectCommand, HeadObjectCommand } = require("@aws-sdk/client-s3");
  const s3 = new S3Client({
    endpoint: minioUrl,
    region: "us-east-1",
    forcePathStyle: true,
    credentials: { accessKeyId: "minioadmin", secretAccessKey: "minioadmin" },
  });
  const media = join(FIXTURES, "media");
  let put = 0;
  for (const p of walk(media)) {
    const key = relative(media, p).split(sep).join("/");
    const body = readFileSync(p);
    try {
      const h = await s3.send(new HeadObjectCommand({ Bucket: BUCKET, Key: key }));
      if (h.ContentLength === body.length) continue;
    } catch {}
    const type = key.endsWith(".mp3")
      ? "audio/mpeg"
      : key.endsWith(".m4b")
        ? "audio/mp4"
        : "image/jpeg";
    await s3.send(
      new PutObjectCommand({ Bucket: BUCKET, Key: key, Body: body, ContentType: type }),
    );
    put++;
  }
  s3.destroy();
  return put;
}

// ---------------------------------------------------------------------------------------- API steps

async function ensureAdmin() {
  const list = serverCli(["user", "list"]);
  if (list.status !== 0) throw new Error(`user list failed: ${list.stderr}`);
  if (new RegExp(`\\b${USERS.admin.username}\\b`).test(list.stdout)) return false;
  const r = serverCli(
    ["user", "create", USERS.admin.username, "--admin", "--password-stdin"],
    `${USERS.admin.password}\n`,
  );
  if (r.status !== 0) throw new Error(`user create failed: ${r.stderr}`);
  return true;
}

async function ensureUser(admin, u) {
  const { users } = await admin.get("/api/admin/users");
  const found = users.find((x) => x.username === u.username);
  if (found) return found;
  const r = await admin.post("/api/admin/users", {
    username: u.username,
    password: u.password,
    displayName: u.username[0].toUpperCase() + u.username.slice(1),
    isAdmin: u.isAdmin,
  });
  return r.user;
}

/** Two-factor for `user`: reuse the stored secret, else (re)enrol and keep the new secret. */
async function ensureTotp(admin, base, userId, user) {
  const saved = readJson(CREDENTIALS_FILE)?.users?.ops?.totpSecret;
  const { user: info } = await admin.get(`/api/admin/users/${userId}`);
  if (info.totpEnabled && saved) return saved;
  if (info.totpEnabled) await admin.post(`/api/admin/users/${userId}/totp-reset`, {});
  const api = await login(base, user);
  const { secret } = await api.post("/api/me/totp/begin", { password: user.password });
  const r = await withTotp(secret, async (code) => {
    const x = await api.json("POST", "/api/me/totp/confirm", {
      body: { code },
      expect: [200, 400],
    });
    return { ok: x.status === 200, code: x.data?.error?.code, data: x.data };
  });
  if (!r.ok) throw new Error(`TOTP enrolment failed: ${JSON.stringify(r.data)}`);
  return secret;
}

async function ensureLibrary(admin, lib) {
  const { libraries } = await admin.get("/api/admin/libraries");
  const found = libraries.find((l) => l.name === lib.name);
  if (found) return found;
  return (await admin.post("/api/admin/libraries", lib)).library;
}

async function scanAndWait(admin, libraryId, label) {
  const start = await admin.post(`/api/libraries/${libraryId}/scan`, {});
  const runId = start.run.id;
  const run = await waitFor(
    `${label} scan`,
    async () => {
      const r = await admin.get(`/api/libraries/${libraryId}/scans/${runId}`);
      return r.status === "running" ? null : r;
    },
    { timeoutMs: 180_000, intervalMs: 1000 },
  );
  if (run.status !== "ok")
    throw new Error(`${label} scan ${run.status}: ${JSON.stringify(run.error)}`);
  return run;
}

export const DRIVE_SA_LABEL = "Testbed service account";
export const DRIVE_SA_LIBRARY = "Drive Music (service account)";

/** Find a folder by name path below `parent` through the connection's folder browser. */
export async function driveFolder(api, connectionId, names, parent = "root") {
  let id = parent;
  for (const name of names) {
    const r = await api.get(
      `/api/drive/connections/${connectionId}/folders?parent=${encodeURIComponent(id)}`,
    );
    const hit = r.entries.find((e) => e.name === name);
    if (!hit) throw new Error(`Drive folder ${name} not found under ${id}`);
    id = hit.id;
  }
  return id;
}

async function seedDrive(admin, fakesUrl) {
  const status = await admin.get("/api/drive/status");
  if (!status.enabled) return null;
  const { connections } = await admin.get("/api/drive/connections");
  let sa = connections.find((c) => c.label === DRIVE_SA_LABEL && c.status === "connected");
  if (!sa) {
    // The fakes generate the (test-only) key at first start; always fetch it, never read it from disk.
    const key = await (await fetch(`${fakesUrl}/__control/google/service-account.json`)).json();
    sa = (
      await admin.post("/api/drive/connections", {
        mode: "service_account",
        label: DRIVE_SA_LABEL,
        serviceAccountKey: key,
      })
    ).connection;
  }
  const { libraries } = await admin.get("/api/libraries");
  let lib = libraries.find((l) => l.name === DRIVE_SA_LIBRARY);
  if (!lib) {
    const folder = await driveFolder(admin, sa.id, ["SoundBucket Test", "Music"]);
    lib = (
      await admin.post("/api/libraries", {
        name: DRIVE_SA_LIBRARY,
        kind: "music",
        source: { type: "gdrive", connectionId: sa.id, folder },
      })
    ).library;
  }
  return { serviceAccountConnection: sa.id, library: lib.id };
}

async function fakesReady(fakesUrl) {
  try {
    const r = await fetch(`${fakesUrl}/__control/state`);
    return r.ok;
  } catch {
    return false;
  }
}

/**
 * Seed a running bed. `onLidarrLibrary(id)` is called with the music library id so the driver can
 * switch Lidarr on (it recreates the SoundBucket container); it returns true when it restarted.
 */
export async function seed({ settings, onLidarrLibrary }) {
  const t0 = Date.now();
  const notes = [];
  const s = settings ?? readJson(SETTINGS_FILE);
  const u = urls(s);
  if (existsSync(CA_FILE)) process.env.NODE_EXTRA_CA_CERTS ??= CA_FILE;
  const catalog = loadCatalog();

  const plan = buildFixtures(catalog);
  const uploaded = await uploadFixtures(u.minioUrl);
  console.log(`seed: fixtures in MinIO (${uploaded} uploaded, rest unchanged)`);

  await ensureAdmin();
  const creds = { publicUrl: u.publicUrl, users: {} };
  for (const [role, x] of Object.entries(USERS))
    creds.users[role] = { username: x.username, password: x.password };
  // The plain port: bearer tokens, no CSRF, no TLS dependency for seeding.
  let admin = await login(u.plainUrl, USERS.admin);
  const ids = { users: {}, libraries: {} };
  ids.users.admin = admin.session.user.id;
  for (const role of ["member", "member2", "ops"]) {
    ids.users[role] = (await ensureUser(admin, USERS[role])).id;
  }
  creds.users.ops.totpSecret = await ensureTotp(admin, u.plainUrl, ids.users.ops, USERS.ops);
  await admin.patch(`/api/admin/users/${ids.users.member}`, {
    maxLibraries: 2,
    maxStorageBytes: 2 * 1024 ** 3,
    canUseDrive: true,
  });
  await admin.patch(`/api/admin/users/${ids.users.member2}`, {
    maxLibraries: 1,
    maxStorageBytes: 512 * 1024 ** 2,
  });

  for (const [k, lib] of Object.entries(LIBRARIES))
    ids.libraries[k] = (await ensureLibrary(admin, lib)).id;
  const grant = (lib, user, body) =>
    admin.put(`/api/admin/libraries/${ids.libraries[lib]}/grants/${ids.users[user]}`, body);
  for (const lib of ["books", "music", "podcasts"]) {
    await grant(lib, "member", { role: "listener", canDownload: true, canUpload: true });
  }
  // The second member: music without downloads and podcasts, no audiobooks (isolation tests).
  await grant("music", "member2", { role: "listener", canDownload: false });
  await grant("podcasts", "member2", { role: "listener", canDownload: true });

  // Lidarr needs an existing music library at boot; the driver restarts SoundBucket with it.
  if (onLidarrLibrary && (await onLidarrLibrary(ids.libraries.music))) {
    admin = await login(u.plainUrl, USERS.admin);
  }

  const books = await scanAndWait(admin, ids.libraries.books, "Audiobooks");
  const music = await scanAndWait(admin, ids.libraries.music, "Music");
  console.log(
    `seed: scanned (books ${books.counts.items} items, music ${music.counts.items} items)`,
  );

  const lidarr = await admin.get("/api/requests/config");
  if (lidarr.enabled) {
    await admin.patch(`/api/admin/users/${ids.users.member}`, { musicRequests: "auto" });
    await admin.patch(`/api/admin/users/${ids.users.member2}`, { musicRequests: "approval" });
  } else {
    notes.push("Lidarr requests are off (SB_LIDARR_URL unset).");
  }

  const alice = await login(u.plainUrl, USERS.member);
  // A per-user library for the member (SB_USER_LIBRARY_PREFIX).
  const mine = (await alice.get("/api/libraries")).libraries.find((l) => l.owned);
  ids.libraries.alicePersonal = mine
    ? mine.id
    : (await alice.post("/api/libraries", { name: "Alice Uploads", kind: "music" })).library.id;

  // Podcasts from the fakes' feeds (only when the real fakes are running).
  if (await fakesReady(u.fakesUrl)) {
    for (const p of catalog.podcasts) {
      const r = await admin.json("POST", "/api/podcasts", {
        body: { libraryId: ids.libraries.podcasts, feedUrl: `http://fakes:9100/feeds/${p.id}.xml` },
        expect: [201, 409],
      });
      const podcastId = r.status === 201 ? r.data.id : r.data.error.podcastId;
      await alice.json("PUT", `/api/podcasts/${podcastId}/follow`, { expect: 204 });
    }
  } else {
    notes.push("fakes service is the placeholder (no /__control/state): podcasts were not added.");
  }

  // Google Drive (fake Google): the admin's service-account connection and a Drive music library.
  if (await fakesReady(u.fakesUrl)) {
    ids.drive = await seedDrive(admin, u.fakesUrl);
  }

  // The member's personal state: a playlist, likes, book progress.
  const { albums } = await alice.get("/api/albums?sort=title&limit=50");
  const first = albums.find((a) => a.title === plan.facts.albums[0]?.title) ?? albums[0];
  const { playlists } = await alice.get("/api/playlists");
  if (first && !playlists.some((p) => p.name === "Testbed Mix")) {
    await alice.post("/api/playlists", { name: "Testbed Mix", albumId: first.id });
  }
  if (first) {
    const detail = await alice.get(`/api/albums/${first.id}`);
    await alice.post("/api/likes", {
      trackIds: detail.tracks.slice(0, 2).map((t) => t.id),
      liked: true,
    });
  }
  const { items } = await alice.get("/api/items?kind=book&sort=title");
  if (items[0] && !items[0].progress) {
    await alice.put(`/api/progress/books/${items[0].id}`, {
      positionMs: 3000,
      durationMs: items[0].durationMs || 30000,
      isFinished: false,
      clientUpdatedAt: Date.now(),
      deviceId: "testbed-seed",
    });
  }

  creds.ids = ids;
  creds.fixtures = plan.facts;
  writeJson(CREDENTIALS_FILE, creds);
  console.log(`seed: done in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  return { notes, ids };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  seed({ settings: readJson(SETTINGS_FILE) }).catch((e) => {
    console.error(`seed: ${e.message}`);
    process.exit(1);
  });
}

export { Api };
