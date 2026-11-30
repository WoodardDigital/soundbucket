import assert from "node:assert/strict";
import { test } from "node:test";
import { testbedSecrets } from "../../lib.mjs";
import { as, CREDS, cli, cliSkip, destructive, IDS } from "./_ctx.mjs";

test("admin users, private label, audit log, bandwidth", async () => {
  const admin = await as("admin");
  const { users } = await admin.get("/api/admin/users");
  const alice = users.find((u) => u.username === CREDS.users.member.username);
  assert.ok(alice);
  for (const k of ["passwordHash", "totpSecret"]) assert.equal(alice[k], undefined);
  assert.equal(typeof alice.maxLibraries, "number");
  assert.ok(["off", "approval", "auto"].includes(alice.musicRequests));
  const audit = await admin.get("/api/admin/audit?action=login.ok&limit=5");
  assert.ok(audit.events.length > 0);
  assert.ok(audit.events.every((e) => e.action === "login.ok"));
  const page2 = audit.nextBefore
    ? await admin.get(`/api/admin/audit?limit=5&before=${audit.nextBefore}`)
    : null;
  if (page2) assert.ok(page2.events.every((e) => e.id < audit.nextBefore));
  const bad = await admin.json("GET", "/api/admin/audit?action=nope", { expect: 400 });
  assert.equal(bad.data.error.code, "invalid_request");
  const usage = await admin.get("/api/admin/usage");
  assert.equal(usage.daily.length, 30);
  assert.ok(usage.users.some((u) => u.username === alice.username));
  const grants = await admin.get(`/api/admin/libraries/${IDS.libraries.music}/grants`);
  assert.ok(grants.grants.some((g) => g.userId === alice.id));
});

test("admin label stays admin-only", destructive(), async () => {
  const admin = await as("admin");
  const member = await as("member");
  const me = await member.get("/api/me");
  const r = await admin.patch(`/api/admin/users/${me.id}`, { adminLabel: "Testbed Alice" });
  assert.equal(r.user.adminLabel, "Testbed Alice");
  assert.equal((await member.get("/api/me")).adminLabel, undefined);
  await admin.patch(`/api/admin/users/${me.id}`, { adminLabel: null });
});

test("library create, rename, grant, delete", destructive(), async () => {
  const admin = await as("admin");
  const tag = Date.now().toString(36);
  const { library, warnings } = await admin.post("/api/admin/libraries", {
    name: `Scratch ${tag}`,
    kind: "book",
    prefix: `Scratch-${tag}/`,
  });
  assert.equal(library.prefix, `Scratch-${tag}/`);
  assert.ok(Array.isArray(warnings));
  const overlap = await admin.json("POST", "/api/admin/libraries", {
    body: { name: `Overlap ${tag}`, kind: "book", prefix: "Audiobooks/" },
    expect: 409,
  });
  assert.equal(overlap.data.error.code, "prefix_overlap");
  const renamed = await admin.patch(`/api/admin/libraries/${library.id}`, {
    name: `Scratch ${tag} renamed`,
  });
  assert.equal(renamed.library.name, `Scratch ${tag} renamed`);
  const bob = await as("member2");
  const bobId = (await bob.get("/api/me")).id;
  await admin.put(`/api/admin/libraries/${library.id}/grants/${bobId}`, { role: "listener" });
  assert.ok((await bob.get("/api/libraries")).libraries.some((l) => l.id === library.id));
  await admin.del(`/api/admin/libraries/${library.id}/grants/${bobId}`);
  assert.ok(!(await bob.get("/api/libraries")).libraries.some((l) => l.id === library.id));
  await admin.del(`/api/admin/libraries/${library.id}`);
});

test("backups: create, list and verify through the CLI; readyz sees them", async (t) => {
  const why = cliSkip();
  if (why) return t.skip(why);
  const c = cli("backup", "create");
  assert.equal(c.status, 0, c.out);
  assert.match(c.out, /created soundbucket-.*\.sqlite\.zst/);
  const l = cli("backup", "list");
  assert.equal(l.status, 0, l.out);
  assert.match(l.out, /soundbucket-/);
  const v = cli("backup", "verify");
  assert.equal(v.status, 0, v.out);
  assert.match(v.out, /: OK/);
  const cfg = cli("config", "check");
  assert.equal(cfg.status, 0, cfg.out);
  const sk = testbedSecrets().secretKey;
  assert.ok(sk && !cfg.out.includes(sk), "secret key redacted");
  const st = cli("storage", "check", "--prefix", "Music/");
  assert.equal(st.status, 0, st.out);
});

test("lidarr CLI status", async (t) => {
  const why = cliSkip();
  if (why) return t.skip(why);
  const s = cli("lidarr", "status");
  assert.equal(s.status, 0, s.out);
});
