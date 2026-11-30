import { describe, expect, it } from "vitest";
import {
  createSecrets,
  DecryptError,
  decryptEnvelope,
  deriveKey,
  encryptEnvelope,
  hashToken,
  hmacHex,
  KEY_INFO,
  randomToken,
  safeEqual,
  safeEqualBuffers,
} from "../../src/auth/crypto.js";

const KEY = "insecure-test-key-do-not-use-in-prod-0123456789";

describe("deriveKey", () => {
  it("is deterministic, 32 bytes, and distinct per info label and per secret", () => {
    const a = deriveKey(KEY, KEY_INFO.totpEncryption);
    expect(a).toHaveLength(32);
    expect(deriveKey(KEY, KEY_INFO.totpEncryption).equals(a)).toBe(true);
    expect(deriveKey(KEY, KEY_INFO.recoveryCodeHmac).equals(a)).toBe(false);
    expect(deriveKey(`${KEY}x`, KEY_INFO.totpEncryption).equals(a)).toBe(false);
  });
  it("rejects short secrets", () => {
    expect(() => deriveKey("short", "x")).toThrow(/at least 32/);
  });
});

describe("AES-256-GCM envelope", () => {
  const key = deriveKey(KEY, KEY_INFO.totpEncryption);

  it("round-trips and uses a fresh IV each time", () => {
    const a = encryptEnvelope(key, "JBSWY3DPEHPK3PXP");
    const b = encryptEnvelope(key, "JBSWY3DPEHPK3PXP");
    expect(a).not.toBe(b);
    expect(a.startsWith("v1:")).toBe(true);
    expect(a.split(":")).toHaveLength(4);
    expect(decryptEnvelope(key, a)).toBe("JBSWY3DPEHPK3PXP");
    expect(decryptEnvelope(key, encryptEnvelope(key, "", "ctx"), "ctx")).toBe("");
  });

  it("detects tampering of any component", () => {
    const parts = encryptEnvelope(key, "secret value").split(":");
    for (const i of [1, 2, 3]) {
      const t = [...parts];
      const buf = Buffer.from(t[i] ?? "", "base64url");
      buf[0] = (buf[0] ?? 0) ^ 1;
      t[i] = buf.toString("base64url");
      expect(() => decryptEnvelope(key, t.join(":"))).toThrow(DecryptError);
    }
  });

  it("fails with the wrong key, wrong AAD, wrong version and garbage", () => {
    const env = encryptEnvelope(key, "x", "user-1");
    expect(() =>
      decryptEnvelope(deriveKey(`${KEY}2`, KEY_INFO.totpEncryption), env, "user-1"),
    ).toThrow(DecryptError);
    expect(() => decryptEnvelope(key, env, "user-2")).toThrow(DecryptError);
    expect(() => decryptEnvelope(key, env)).toThrow(DecryptError);
    expect(() => decryptEnvelope(key, env.replace("v1:", "v2:"), "user-1")).toThrow(DecryptError);
    expect(() => decryptEnvelope(key, "nonsense")).toThrow(DecryptError);
    expect(() => decryptEnvelope(key, "v1:a:b:c")).toThrow(DecryptError);
  });
});

describe("tokens and hashing", () => {
  it("random tokens are base64url and unique", () => {
    const t = randomToken();
    expect(t).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(randomToken()).not.toBe(t);
    expect(randomToken(24)).toHaveLength(32);
  });
  it("hashToken is sha256 hex", () => {
    expect(hashToken("abc")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
  });
  it("constant-time helpers", () => {
    expect(safeEqual("a", "a")).toBe(true);
    expect(safeEqual("a", "b")).toBe(false);
    expect(safeEqual("a", "aa")).toBe(false);
    expect(safeEqualBuffers(Buffer.from("ab"), Buffer.from("ab"))).toBe(true);
    expect(safeEqualBuffers(Buffer.from("ab"), Buffer.from("a"))).toBe(false);
  });
  it("hmacHex matches RFC 4231 test case 2", () => {
    expect(hmacHex(Buffer.from("Jefe"), "what do ya want for nothing?")).toBe(
      "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843",
    );
  });
});

describe("createSecrets", () => {
  it("encrypts with its derived key and the HMAC depends on the key", () => {
    const s = createSecrets(KEY);
    expect(s.decrypt(s.encrypt("hello", "u"), "u")).toBe("hello");
    expect(() => createSecrets(`${KEY}!`).decrypt(s.encrypt("hello", "u"), "u")).toThrow(
      DecryptError,
    );
    expect(s.recoveryCodeHmac("abcde-fghjk")).toBe(s.recoveryCodeHmac("abcde-fghjk"));
    expect(s.recoveryCodeHmac("abcde-fghjk")).not.toBe(
      createSecrets(`${KEY}!`).recoveryCodeHmac("abcde-fghjk"),
    );
  });
});
