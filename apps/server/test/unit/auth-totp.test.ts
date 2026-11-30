import { describe, expect, it } from "vitest";
import {
  base32Decode,
  base32Encode,
  generateTotpSecret,
  hotp,
  otpauthUri,
  timeStep,
  totpAt,
  verifyTotp,
} from "../../src/auth/totp.js";

// RFC 6238 appendix B, SHA-1, secret "12345678901234567890", 8 digits.
const RFC_SECRET = base32Encode(Buffer.from("12345678901234567890"));
const VECTORS: [number, string][] = [
  [59, "94287082"],
  [1111111109, "07081804"],
  [1111111111, "14050471"],
  [1234567890, "89005924"],
  [2000000000, "69279037"],
  [20000000000, "65353130"],
];

describe("base32", () => {
  it("matches RFC 4648 vectors", () => {
    for (const [plain, enc] of [
      ["", ""],
      ["f", "MY"],
      ["fo", "MZXQ"],
      ["foo", "MZXW6"],
      ["foob", "MZXW6YQ"],
      ["fooba", "MZXW6YTB"],
      ["foobar", "MZXW6YTBOI"],
    ] as const) {
      expect(base32Encode(Buffer.from(plain))).toBe(enc);
      expect(base32Decode(enc).toString()).toBe(plain);
    }
  });
  it("decodes tolerantly and rejects garbage", () => {
    expect(base32Decode("mzxw 6ytb-oi==").toString()).toBe("foobar");
    expect(() => base32Decode("MZXW1")).toThrow();
  });
  it("secret is 20 random bytes as 32 base32 chars", () => {
    const s = generateTotpSecret();
    expect(s).toMatch(/^[A-Z2-7]{32}$/);
    expect(base32Decode(s)).toHaveLength(20);
    expect(generateTotpSecret()).not.toBe(s);
  });
});

describe("RFC 6238", () => {
  it("passes the SHA-1 test vectors", () => {
    for (const [t, code] of VECTORS) {
      expect(totpAt(RFC_SECRET, t * 1000, { digits: 8 })).toBe(code);
    }
  });
  it("RFC 4226 HOTP vectors", () => {
    const secret = Buffer.from("12345678901234567890");
    const expected = ["755224", "287082", "359152", "969429", "338314"];
    expected.forEach((e, i) => {
      expect(hotp(secret, i)).toBe(e);
    });
  });
  it("6-digit codes are the last 6 digits of the 8-digit vectors", () => {
    expect(totpAt(RFC_SECRET, 59_000)).toBe("287082");
  });
});

describe("verifyTotp", () => {
  const now = 1_700_000_000_000;
  const step = timeStep(now);
  const at = (s: number) => totpAt(RFC_SECRET, s * 30_000);

  it("accepts current and +-1 steps and returns the matched step", () => {
    expect(verifyTotp(RFC_SECRET, at(step), { nowMs: now })).toEqual({ ok: true, step });
    expect(verifyTotp(RFC_SECRET, at(step - 1), { nowMs: now })).toEqual({
      ok: true,
      step: step - 1,
    });
    expect(verifyTotp(RFC_SECRET, at(step + 1), { nowMs: now })).toEqual({
      ok: true,
      step: step + 1,
    });
  });
  it("rejects beyond the window", () => {
    expect(verifyTotp(RFC_SECRET, at(step - 2), { nowMs: now }).ok).toBe(false);
    expect(verifyTotp(RFC_SECRET, at(step + 2), { nowMs: now }).ok).toBe(false);
  });
  it("refuses replay: a step at or below the last accepted one", () => {
    expect(verifyTotp(RFC_SECRET, at(step), { nowMs: now, lastStep: step }).ok).toBe(false);
    expect(verifyTotp(RFC_SECRET, at(step - 1), { nowMs: now, lastStep: step }).ok).toBe(false);
    expect(verifyTotp(RFC_SECRET, at(step + 1), { nowMs: now, lastStep: step })).toEqual({
      ok: true,
      step: step + 1,
    });
    expect(verifyTotp(RFC_SECRET, at(step), { nowMs: now, lastStep: step - 1 }).ok).toBe(true);
  });
  it("rejects malformed codes and tolerates spaces", () => {
    for (const bad of ["", "12345", "1234567", "abcdef", "12 34 5"]) {
      expect(verifyTotp(RFC_SECRET, bad, { nowMs: now }).ok).toBe(false);
    }
    const c = at(step);
    expect(verifyTotp(RFC_SECRET, `${c.slice(0, 3)} ${c.slice(3)}`, { nowMs: now }).ok).toBe(true);
  });
});

describe("otpauthUri", () => {
  it("builds a Key Uri Format URI with the SoundBucket issuer", () => {
    const uri = new URL(otpauthUri({ secret: "ABC234", account: "alice@x y" }));
    expect(uri.protocol).toBe("otpauth:");
    expect(uri.host).toBe("totp");
    expect(decodeURIComponent(uri.pathname)).toBe("/SoundBucket:alice@x y");
    expect(Object.fromEntries(uri.searchParams)).toEqual({
      secret: "ABC234",
      issuer: "SoundBucket",
      algorithm: "SHA1",
      digits: "6",
      period: "30",
    });
  });
});
