import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MAX_PASSKEYS, type NewPasskey, passkeyView } from "../../src/auth/passkeys.js";
import { type AuthEnv, makeAuthEnv } from "../helpers/auth-env.js";

let env: AuthEnv;
beforeEach(() => {
  env = makeAuthEnv();
});
afterEach(() => env.cleanup());

const user = (name: string) => env.svc.users.create({ username: name, passwordHash: "x" });
let n = 0;
const input = (userId: string, o: Partial<NewPasskey> = {}): NewPasskey => ({
  userId,
  userHandle: "aGFuZGxl",
  rpId: "sb.example.test",
  name: "Passkey",
  credentialId: `cred-${n++}`,
  publicKey: new Uint8Array([1, 2, 3]),
  signCount: 0,
  transports: ["usb"],
  aaguid: "00000000-0000-0000-0000-000000000000",
  deviceType: "single_device",
  backedUp: false,
  ...o,
});

describe("passkeys store", () => {
  it("re-checks the limit inside the insert and refuses a duplicate credential", () => {
    const a = user("alice");
    const b = user("bob");
    const store = env.svc.passkeys;
    for (let i = 0; i < MAX_PASSKEYS; i++) expect(store.insert(input(a.id)).ok).toBe(true);
    expect(store.insert(input(a.id))).toEqual({ ok: false, reason: "limit" });
    expect(store.insert(input(b.id, { credentialId: "cred-0" }))).toEqual({
      ok: false,
      reason: "exists",
    });
    expect(store.countForUser(a.id)).toBe(MAX_PASSKEYS);
    expect(store.countsByUser().get(a.id)).toBe(MAX_PASSKEYS);
    expect(store.countsByUser().get(b.id)).toBeUndefined();
  });

  it("shares one handle per user and counts other-host rows apart", () => {
    const a = user("alice");
    const store = env.svc.passkeys;
    const fresh = store.handleFor(a.id);
    expect(Buffer.from(fresh, "base64url")).toHaveLength(32);
    expect(store.handleFor(a.id)).not.toBe(fresh); // nothing stored yet: new each time
    store.insert(input(a.id, { userHandle: fresh }));
    expect(store.handleFor(a.id)).toBe(fresh);
    store.insert(input(a.id, { rpId: "old.example.test", userHandle: fresh }));
    expect(store.countUsable(a.id, "sb.example.test")).toBe(1);
    expect(store.countOtherRp("sb.example.test")).toBe(1);
    expect(store.findByCredential("cred-x", "sb.example.test")).toBeUndefined();
    const old = store.listForUser(a.id).find((r) => r.rpId === "old.example.test");
    if (!old) throw new Error("missing row");
    expect(store.findByCredential(old.credentialId, "sb.example.test")).toBeUndefined();
    expect(passkeyView(old, "sb.example.test")).toMatchObject({
      usable: false,
      transports: ["usb"],
    });
    expect(passkeyView(old, null).usable).toBe(false);
  });

  it("renames and removes only the owner's rows", () => {
    const a = user("alice");
    const b = user("bob");
    const store = env.svc.passkeys;
    const res = store.insert(input(a.id));
    if (!res.ok) throw new Error("insert failed");
    expect(store.rename(b.id, res.passkey.id, "x")).toBeUndefined();
    expect(store.remove(b.id, res.passkey.id)).toBeUndefined();
    expect(store.rename(a.id, res.passkey.id, "Key")?.name).toBe("Key");
    store.recordUse(res.passkey.id, { signCount: 7, backedUp: true });
    expect(store.getOwn(a.id, res.passkey.id)).toMatchObject({
      signCount: 7,
      backedUp: true,
      lastUsedAt: env.clock.t,
    });
    store.insert(input(a.id));
    expect(store.removeAll(a.id)).toBe(2);
    expect(store.listForUser(a.id)).toEqual([]);
  });
});
