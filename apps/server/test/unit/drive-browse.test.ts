import { afterEach, describe, expect, it } from "vitest";
import {
  type DriveEnv,
  makeDriveEnv,
  SERVER_CLIENT_ID,
  SERVER_CLIENT_SECRET,
} from "../helpers/drive-env.js";
import { makeDriveMediaEnv } from "../helpers/drive-media-env.js";

let e: DriveEnv | undefined;
afterEach(async () => {
  await e?.cleanup();
  e = undefined;
});

const url = (id: string, q = "") => `/api/drive/connections/${id}/folders${q}`;

async function serverConn(
  env: DriveEnv,
  s: Awaited<ReturnType<DriveEnv["user"]>>,
): Promise<string> {
  const id = (
    await env.http.api.post("/api/drive/connections", { mode: "server" }, env.as(s))
  ).json().connection.id as string;
  await env.authorizeAndCallback(s, id);
  return id;
}

async function saConn(env: DriveEnv, s: Awaited<ReturnType<DriveEnv["user"]>>): Promise<string> {
  const sa = env.fake.registerServiceAccount();
  const r = await env.http.api.post(
    "/api/drive/connections",
    { mode: "service_account", serviceAccountKey: sa.key },
    env.as(s),
  );
  return r.json().connection.id as string;
}

describe("GET /api/drive/connections/:id/folders", () => {
  it("lists My Drive folders for the owner, then opens a folder with its name", async () => {
    e = await makeDriveEnv();
    const a = await e.user("alice");
    const { id } = await e.connectByo(a);
    const books = e.fake.addFolder("Audiobooks");
    const inner = e.fake.addFolder("Dune", { parents: [books.id] });
    e.fake.addFolder("Binned", { trashed: true });
    e.fake.addFile("loose.mp3", "x");

    const root = await e.http.api.get(url(id, "?parent=root"), e.as(a));
    expect(root.statusCode).toBe(200);
    expect(root.json()).toEqual({
      parent: { id: "root", name: "My Drive" },
      entries: [{ id: books.id, name: "Audiobooks", kind: "folder" }],
      nextPageToken: null,
      sharedDrivesAvailable: true,
    });
    const sub = await e.http.api.get(url(id, `?parent=${books.id}`), e.as(a));
    expect(sub.json()).toEqual({
      parent: { id: books.id, name: "Audiobooks" },
      entries: [{ id: inner.id, name: "Dune", kind: "folder" }],
      nextPageToken: null,
      sharedDrivesAvailable: true,
    });
    const qs = e.fake.requests
      .filter((r) => r.path === "/drive/v3/files" && r.query.get("q"))
      .map((r) => r.query.get("q"));
    expect(qs).toContain(
      `'${e.fake.myDriveRoot}' in parents and mimeType = 'application/vnd.google-apps.folder' and trashed = false`.replace(
        e.fake.myDriveRoot,
        "root",
      ),
    );
  });

  it("is owner only: another user and a non-owner admin get 404", async () => {
    e = await makeDriveEnv();
    const a = await e.user("alice");
    const b = await e.user("bob");
    const admin = await e.user("root", { admin: true });
    const { id } = await e.connectByo(a);
    for (const who of [b, admin]) {
      const r = await e.http.api.get(url(id, "?parent=root"), e.as(who));
      expect(r.statusCode).toBe(404);
      expect(r.body).not.toContain("entries");
    }
  });

  it("needs a connected connection", async () => {
    e = await makeDriveEnv();
    const a = await e.user("alice");
    const created = await e.http.api.post(
      "/api/drive/connections",
      {
        mode: "byo",
        scopeLevel: "read",
        clientId: "user-app-654321.apps.googleusercontent.com",
        clientSecret: "SENTINEL-USER-CLIENT-SECRET-0002",
      },
      e.as(a),
    );
    const r = await e.http.api.get(url(created.json().connection.id, "?parent=root"), e.as(a));
    expect(r.statusCode).toBe(409);
    expect(r.json().error.code).toBe("drive_needs_reconnect");
  });

  it("refuses browsing for the server app at file scope, allows it at broad scope", async () => {
    e = await makeDriveEnv();
    const a = await e.user("alice");
    const id = await serverConn(e, a);
    const r = await e.http.api.get(url(id, "?parent=root"), e.as(a));
    expect(r.statusCode).toBe(409);
    expect(r.json().error.code).toBe("drive_browse_unavailable");
    await e.cleanup();

    e = await makeDriveEnv({ config: { appScope: "full", broadScopeAck: true } });
    const a2 = await e.user("alice");
    const id2 = await serverConn(e, a2);
    e.fake.addFolder("Music");
    const ok = await e.http.api.get(url(id2, "?parent=root"), e.as(a2));
    expect(ok.statusCode).toBe(200);
    expect(ok.json().entries.map((x: { name: string }) => x.name)).toEqual(["Music"]);
  });

  it("validates parent and pageToken strictly; an injection attempt never reaches Google", async () => {
    e = await makeDriveEnv();
    const a = await e.user("alice");
    const { id } = await e.connectByo(a);
    const before = e.fake.requests.length;
    const bad = [
      "",
      "abc",
      "ROOT",
      "x' or '1'='1",
      "abcdefghij' in parents or name contains 'a",
      `${"a".repeat(101)}`,
      "abcdefghij\n",
      "abcdefghij%27",
      "a b c d e f g h i j",
    ];
    for (const p of bad) {
      const r = await e.http.api.get(url(id, `?parent=${encodeURIComponent(p)}`), e.as(a));
      expect(r.statusCode, p).toBe(400);
      expect(r.json().error.code, p).toBe("drive_folder_invalid");
    }
    const missing = await e.http.api.get(url(id), e.as(a));
    expect(missing.statusCode).toBe(400);
    const longToken = await e.http.api.get(
      url(id, `?parent=root&pageToken=${"a".repeat(2049)}`),
      e.as(a),
    );
    expect(longToken.statusCode).toBe(400);
    expect(e.fake.requests.length).toBe(before);
  });

  it("answers 400 for a missing folder and for something that is not a folder", async () => {
    e = await makeDriveEnv();
    const a = await e.user("alice");
    const { id } = await e.connectByo(a);
    const file = e.fake.addFile("song.mp3", "x");
    const gone = await e.http.api.get(url(id, "?parent=doesnotexist123"), e.as(a));
    expect(gone.statusCode).toBe(400);
    expect(gone.json().error).toMatchObject({
      code: "drive_folder_invalid",
      message: "That folder was not found, or this connection cannot see it.",
    });
    const notFolder = await e.http.api.get(url(id, `?parent=${file.id}`), e.as(a));
    expect(notFolder.statusCode).toBe(400);
    expect(notFolder.json().error.code).toBe("drive_folder_invalid");
  });

  it("lists Shared drives for parent=shared and opens one by its id; passes the page token through", async () => {
    e = await makeDriveEnv();
    const a = await e.user("alice");
    const { id } = await e.connectByo(a);
    for (let i = 0; i < 101; i++) {
      e.fake.sharedDrives.push({
        id: `sd${String(i).padStart(3, "0")}abcdefgh`,
        name: `Team ${i}`,
      });
    }
    const p1 = (await e.http.api.get(url(id, "?parent=shared"), e.as(a))).json();
    expect(p1.parent).toBeNull();
    expect(p1.entries).toHaveLength(100);
    expect(p1.entries[0]).toMatchObject({ kind: "shared_drive" });
    expect(p1.nextPageToken).toBe("100");
    const p2 = (await e.http.api.get(url(id, "?parent=shared&pageToken=100"), e.as(a))).json();
    expect(p2.entries).toHaveLength(1);
    expect(p2.nextPageToken).toBeNull();
    const req = e.fake.requests.filter((r) => r.path === "/drive/v3/drives");
    expect(req[1]?.query.get("pageToken")).toBe("100");
    expect(req[0]?.query.get("fields")).toBe("nextPageToken,drives(id,name)");

    // A shared drive's id is also its root folder's id.
    const sdRoot = e.fake.addFolder("Team Drive", {
      id: "sdrootabcdefgh",
      parents: [],
      driveId: "sdrootabcdefgh",
    });
    e.fake.addFolder("Inside", { parents: [sdRoot.id], driveId: sdRoot.id });
    const open = (await e.http.api.get(url(id, `?parent=${sdRoot.id}`), e.as(a))).json();
    expect(open.parent).toEqual({ id: sdRoot.id, name: "Team Drive" });
    expect(open.entries.map((x: { name: string }) => x.name)).toEqual(["Inside"]);
    // Listed in the Shared drive's own corpus, not the `user` corpus (which omits Shared drive items).
    const listed = e.fake.requests.filter((r) => r.path === "/drive/v3/files").at(-1);
    expect(listed?.query.get("corpora")).toBe("drive");
    expect(listed?.query.get("driveId")).toBe(sdRoot.id);
    // A My Drive folder stays in the `user` corpus.
    const mine = e.fake.addFolder("Mine");
    await e.http.api.get(url(id, `?parent=${mine.id}`), e.as(a));
    const myList = e.fake.requests.filter((r) => r.path === "/drive/v3/files").at(-1);
    expect(myList?.query.get("corpora")).toBe("user");
    expect(myList?.query.get("driveId")).toBeNull();
  });

  it("paginates folders with the opaque token", async () => {
    e = await makeDriveEnv();
    const a = await e.user("alice");
    const { id } = await e.connectByo(a);
    for (let i = 0; i < 205; i++) e.fake.addFolder(`F${String(i).padStart(3, "0")}`);
    const p1 = (await e.http.api.get(url(id, "?parent=root"), e.as(a))).json();
    expect(p1.entries).toHaveLength(200);
    expect(p1.nextPageToken).toBe("200");
    const p2 = (await e.http.api.get(url(id, "?parent=root&pageToken=200"), e.as(a))).json();
    expect(p2.entries).toHaveLength(5);
    expect(p2.nextPageToken).toBeNull();
    const last = e.fake.requests.filter((r) => r.path === "/drive/v3/files").at(-1);
    expect(last?.query.get("pageToken")).toBe("200");
    expect(last?.query.get("pageSize")).toBe("200");
    expect(last?.query.get("orderBy")).toBe("folder,name_natural");
  });

  it("service account: root means folders shared with the account", async () => {
    e = await makeDriveEnv();
    const a = await e.user("alice");
    const id = await saConn(e, a);
    e.fake.addFolder("Shared in", { sharedWithMe: true });
    e.fake.addFolder("Not shared");
    const r = (await e.http.api.get(url(id, "?parent=root"), e.as(a))).json();
    expect(r.parent).toEqual({ id: "root", name: "Shared with me" });
    expect(r.entries.map((x: { name: string }) => x.name)).toEqual(["Shared in"]);
    expect(r.sharedDrivesAvailable).toBe(true);
    const q = e.fake.requests
      .filter((x) => x.path === "/drive/v3/files")
      .map((x) => x.query.get("q"))
      .at(-1);
    expect(q).toBe(
      "sharedWithMe and mimeType = 'application/vnd.google-apps.folder' and trashed = false",
    );
    // The drives call failing hides the Shared drives tab.
    e.fake.faults.push({
      match: /GET \/drive\/v3\/drives/,
      status: 404,
      body: { error: { code: 404, errors: [{ reason: "notFound" }] } },
      times: 5,
    });
    const off = (await e.http.api.get(url(id, "?parent=root"), e.as(a))).json();
    expect(off.sharedDrivesAvailable).toBe(false);
    const sd = (await e.http.api.get(url(id, "?parent=shared"), e.as(a))).json();
    expect(sd).toEqual({
      parent: null,
      entries: [],
      nextPageToken: null,
      sharedDrivesAvailable: false,
    });
  });

  it("does not log folder names or tokens", async () => {
    e = await makeDriveEnv();
    const a = await e.user("alice");
    const { id } = await e.connectByo(a);
    e.fake.addFolder("Secret Folder Name");
    const r = await e.http.api.get(url(id, "?parent=root"), e.as(a));
    expect(r.statusCode).toBe(200);
    expect(
      JSON.stringify(e.http.opened.sqlite.prepare("SELECT * FROM audit_events").all()),
    ).not.toContain("Secret Folder Name");
  });
});

describe("drive status and library creation with a broad-scope server app", () => {
  it("status carries browse: true when Drive is enabled", async () => {
    e = await makeDriveEnv();
    const a = await e.user("alice");
    expect((await e.http.api.get("/api/drive/status", e.as(a))).json().browse).toBe(true);
    await e.cleanup();
    e = await makeDriveEnv({ config: { enabled: false } });
    const b = await e.user("bob");
    expect((await e.http.api.get("/api/drive/status", e.as(b))).json().browse).toBe(false);
  });
});

describe("library creation with a broad-scope server app", () => {
  for (const [appScope, level] of [
    ["full", "write"],
    ["readonly", "read"],
  ] as const) {
    it(`creates a library from a chosen folder at scope ${level}; omitting folder is 400 "Choose a folder."`, async () => {
      const m = await makeDriveMediaEnv({
        config: { appScope, broadScopeAck: true },
        probeFile: (async () => ({ ok: false, reason: "skip" })) as never,
      });
      try {
        m.fake.registerClient(SERVER_CLIENT_ID, SERVER_CLIENT_SECRET);
        const a = await m.user("alice");
        const created = await m.api.post(
          "/api/drive/connections",
          { mode: "server" },
          { cookie: a.cookie },
        );
        expect(created.json().connection.scopeLevel).toBe(level);
        const id = created.json().connection.id as string;
        const auth = await m.api.post(
          `/api/drive/connections/${id}/authorize`,
          {},
          { cookie: a.cookie },
        );
        const visit = m.fake.consent(auth.json().authUrl as string);
        await m.api.get(`/api/drive/oauth/callback?${visit.callbackQuery}`, { cookie: a.cookie });
        const folder = m.fake.addFolder("Audiobooks");
        const bad = await m.api.post(
          "/api/libraries",
          { name: "Books", kind: "book", source: { type: "gdrive", connectionId: id } },
          { cookie: a.cookie },
        );
        expect(bad.statusCode, bad.body).toBe(400);
        expect(bad.json().error).toMatchObject({
          code: "drive_folder_invalid",
          message: "Choose a folder.",
        });
        const ok = await m.api.post(
          "/api/libraries",
          {
            name: "Books",
            kind: "book",
            source: { type: "gdrive", connectionId: id, folder: folder.id },
          },
          { cookie: a.cookie },
        );
        expect(ok.statusCode, ok.body).toBe(201);
        await m.scans.idle();
      } finally {
        await m.cleanup();
      }
    });
  }
});
