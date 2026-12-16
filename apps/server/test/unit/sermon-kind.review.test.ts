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
  // The type is fixed at creation: an owner cannot turn a music library into a sermon library.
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
    expect(res.json().error.code).toBe("kind_immutable");
  });
});
