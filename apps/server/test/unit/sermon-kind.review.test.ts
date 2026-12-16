import { sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type DriveMediaEnv, makeDriveMediaEnv } from "../helpers/drive-media-env.js";

let e: DriveMediaEnv;
beforeEach(async () => {
  e = await makeDriveMediaEnv({ uploads: {} });
});
afterEach(async () => {
  await e.cleanup();
});

const kindOf = (id: string) =>
  e.opened.db.all<{ kind: string }>(sql`SELECT kind FROM libraries WHERE id = ${id}`)[0]?.kind;

describe("review: owner PATCH /api/libraries/:id { kind }", () => {
  // `UpdateLibraryRequest.kind` is `book | sermon`, documented as a flip *between* those two. The
  // service never checks what the library currently is, so the owner of a music library can turn
  // it into a sermon (or book) library, which no UI offers and only admins could do before.
  it("refuses to turn an owned music library into a sermon library", async () => {
    const root = e.fake.addFolder("Tunes");
    const alice = await e.user("alice");
    const lib = await e.library(alice, root, "Tunes", "music");
    await e.scans.idle();
    expect(kindOf(lib.id)).toBe("music");

    const res = await e.api.patch(
      `/api/libraries/${lib.id}`,
      { kind: "sermon" },
      { cookie: alice.cookie },
    );
    await e.scans.idle();
    expect(kindOf(lib.id)).toBe("music");
    expect(res.statusCode).toBe(400);
  });
});
