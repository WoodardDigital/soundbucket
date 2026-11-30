import { argon2Sync } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  ARGON2_PARAMS,
  DUMMY_HASH,
  encodePhc,
  hashPassword,
  needsRehash,
  parsePhc,
  validatePassword,
  verifyDummy,
  verifyPassword,
} from "../../src/auth/password.js";

describe("argon2id", () => {
  it("hashes to a PHC string with the OWASP parameters and verifies", async () => {
    const h = await hashPassword("correct horse battery staple");
    expect(h).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$[A-Za-z0-9+/]+\$[A-Za-z0-9+/]+$/);
    const p = parsePhc(h);
    expect(p).toMatchObject({ memoryKiB: 19456, passes: 2, parallelism: 1 });
    expect(p?.salt).toHaveLength(16);
    expect(p?.hash).toHaveLength(32);
    expect(await verifyPassword("correct horse battery staple", h)).toBe(true);
    expect(await verifyPassword("correct horse battery stapl3", h)).toBe(false);
    expect(await verifyPassword("", h)).toBe(false);
    expect(needsRehash(h)).toBe(false);
  });

  it("uses a different salt every time", async () => {
    expect(await hashPassword("same password here")).not.toBe(
      await hashPassword("same password here"),
    );
  });

  it("matches the RFC 9106 argon2id test vector (our PHC encoding round-trips it)", () => {
    const tag = argon2Sync("argon2id", {
      message: Buffer.alloc(32, 1),
      nonce: Buffer.alloc(16, 2),
      secret: Buffer.alloc(8, 3),
      associatedData: Buffer.alloc(12, 4),
      parallelism: 4,
      tagLength: 32,
      memory: 32,
      passes: 3,
    });
    expect(tag.toString("hex")).toBe(
      "0d640df58d78766c08c037a34a8b53c9d01ef0452d75b65eb52520e96b01e659",
    );
    const phc = encodePhc({
      memoryKiB: 32,
      passes: 3,
      parallelism: 4,
      salt: Buffer.alloc(16, 2),
      hash: tag,
    });
    expect(parsePhc(phc)?.hash.equals(tag)).toBe(true);
  });

  it("verifies hashes with other (stronger or weaker) parameters and flags them for rehash", async () => {
    const salt = Buffer.alloc(16, 7);
    const tag = argon2Sync("argon2id", {
      message: Buffer.from("legacy password!"),
      nonce: salt,
      parallelism: 1,
      tagLength: 32,
      memory: 8192,
      passes: 1,
    });
    const phc = encodePhc({ memoryKiB: 8192, passes: 1, parallelism: 1, salt, hash: tag });
    expect(await verifyPassword("legacy password!", phc)).toBe(true);
    expect(needsRehash(phc)).toBe(true);
  });

  it("rejects malformed, foreign and abusive stored hashes without throwing", async () => {
    for (const bad of [
      "",
      "plaintext",
      "$argon2i$v=19$m=19456,t=2,p=1$c2FsdHNhbHQ$aGFzaGhhc2hoYXNoaGFzaA",
      "$argon2id$v=19$m=99999999,t=2,p=1$c2FsdHNhbHRzYWx0$aGFzaGhhc2hoYXNoaGFzaGhhc2g",
      "$argon2id$v=19$m=19456,t=2,p=1$c2FsdHNhbHRzYWx0$",
      // argon2 needs m >= 8 * p; node:crypto throws instead of failing the check
      "$argon2id$v=19$m=8,t=1,p=16$c2FsdHNhbHRzYWx0$aGFzaGhhc2hoYXNoaGFzaGhhc2g",
    ]) {
      expect(parsePhc(bad)).toBeNull();
      expect(await verifyPassword("whatever password", bad)).toBe(false);
    }
  });

  it("DUMMY_HASH is a valid hash with current parameters, and verifyDummy always fails", async () => {
    expect(parsePhc(DUMMY_HASH)).toMatchObject({
      memoryKiB: ARGON2_PARAMS.memoryKiB,
      passes: ARGON2_PARAMS.passes,
      parallelism: ARGON2_PARAMS.parallelism,
    });
    expect(await verifyDummy("anything at all, really")).toBe(false);
  });

  it("verifyDummy costs about as much as a real failed verification", async () => {
    const real = await hashPassword("a real password 123");
    const time = async (fn: () => Promise<unknown>) => {
      const t = performance.now();
      await fn();
      return performance.now() - t;
    };
    await verifyPassword("warmup", real);
    const a = await time(() => verifyPassword("wrong password 1", real));
    const b = await time(() => verifyDummy("wrong password 1"));
    expect(b).toBeGreaterThan(a / 4);
    expect(b).toBeLessThan(a * 4);
  });
});

describe("validatePassword", () => {
  it("enforces 12 to 256 characters and not-the-username", () => {
    expect(validatePassword("a".repeat(11))).toMatch(/at least 12/);
    expect(validatePassword("a".repeat(12))).toBeNull();
    expect(validatePassword("a".repeat(256))).toBeNull();
    expect(validatePassword("a".repeat(257))).toMatch(/at most 256/);
    expect(validatePassword("alice.example", "Alice.Example")).toMatch(/username/);
    expect(validatePassword("alice.example!", "alice.example")).toBeNull();
  });
});
