import { describe, expect, it } from "vitest";
import {
  generateRecoveryCodes,
  normalizeRecoveryCode,
  RECOVERY_ALPHABET,
} from "../../src/auth/recovery-codes.js";

describe("recovery codes", () => {
  it("generates 10 unique codes in xxxxx-xxxxx form without ambiguous characters", () => {
    const codes = generateRecoveryCodes();
    expect(codes).toHaveLength(10);
    expect(new Set(codes).size).toBe(10);
    for (const c of codes) {
      expect(c).toMatch(/^[a-z0-9]{5}-[a-z0-9]{5}$/);
      expect(c).not.toMatch(/[01ilou]/);
    }
    expect(RECOVERY_ALPHABET).not.toMatch(/[01ilou]/);
  });

  it("normalises case, dashes and whitespace", () => {
    expect(normalizeRecoveryCode("abcde-fghjk")).toBe("abcde-fghjk");
    expect(normalizeRecoveryCode(" ABCDE FGHJK ")).toBe("abcde-fghjk");
    expect(normalizeRecoveryCode("abcdefghjk")).toBe("abcde-fghjk");
    expect(normalizeRecoveryCode("a-b-c-d-e-f-g-h-j-k")).toBe("abcde-fghjk");
  });

  it("rejects wrong length and characters outside the alphabet", () => {
    expect(normalizeRecoveryCode("abcde-fghj")).toBeNull();
    expect(normalizeRecoveryCode("abcde-fghjkm")).toBeNull();
    expect(normalizeRecoveryCode("abcde-fghj0")).toBeNull();
    expect(normalizeRecoveryCode("abcde-fghj!")).toBeNull();
    expect(normalizeRecoveryCode("")).toBeNull();
  });
});
