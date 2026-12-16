import { sql } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import { type MediaEnv, makeMediaEnv } from "../helpers/media-env.js";

let env: MediaEnv | undefined;
afterEach(async () => {
  await env?.cleanup();
  env = undefined;
});

async function setup() {
  const e = makeMediaEnv();
  env = e;
  const w = await e.world();
  const cookie = await e.cookieFor(w.admin);
  const sermons = e.svc.libraries.create({ name: "Messages", kind: "sermon", prefix: "sermons/" });
  const patch = (id: string, body: unknown) =>
    e.api.patch(`/api/admin/libraries/${id}`, body, { cookie });
  const audits = () =>
    e.opened.db.all<{ n: number }>(
      sql`SELECT COUNT(*) n FROM audit_events WHERE action = 'library.update'`,
    )[0]?.n;
  return { e, w, sermons, patch, audits, cookie };
}

describe("review: kind is immutable", () => {
  it("a refused patch stores nothing (not even the name) and writes no audit entry", async () => {
    const { e, w, patch, audits } = await setup();
    const before = audits();
    for (const body of [
      { name: "Changed", kind: "sermon" },
      { name: "Changed", bookLayout: "sermons" },
      { name: "Changed", prefix: "moved/", kind: "music" },
    ]) {
      const r = await patch(w.lib.id, body);
      expect([r.statusCode, r.json().error.code]).toEqual([400, "kind_immutable"]);
    }
    expect(e.svc.libraries.get(w.lib.id)).toMatchObject({
      name: "Books",
      kind: "book",
      prefix: "books/",
    });
    expect(audits()).toBe(before);
  });

  // The server's own representation of a sermons library is { kind: "sermon", bookLayout: "folders" }
  // (GET /api/admin/libraries, /api/me). A client that sends a library's fields back unchanged with a
  // new name changes nothing about the type, yet it is refused.
  it("accepts a sermons library's own kind + bookLayout echoed back with a rename", async () => {
    const { sermons, patch, cookie, e } = await setup();
    const listed = (await e.api.get("/api/admin/libraries", { cookie }))
      .json()
      .libraries.find((l: { id: string }) => l.id === sermons.id);
    expect(listed).toMatchObject({ kind: "sermon", bookLayout: "folders" });
    const r = await patch(sermons.id, {
      name: "Renamed",
      kind: listed.kind,
      prefix: listed.prefix,
      bookLayout: listed.bookLayout,
    });
    expect(r.statusCode).toBe(200);
  });

  // HEAD accepted the legacy pair for "sermons" on a library that already is one (a no-op).
  it("accepts the legacy pair { kind: book, bookLayout: sermons } on a sermons library as a no-op", async () => {
    const { sermons, patch } = await setup();
    const r = await patch(sermons.id, { name: "Renamed", kind: "book", bookLayout: "sermons" });
    expect(r.statusCode).toBe(200);
  });
});
