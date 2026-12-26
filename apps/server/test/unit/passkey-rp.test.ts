import { describe, expect, it } from "vitest";
import {
  CEREMONY_LIMITS,
  CEREMONY_TTL_MS,
  createPasskeyCeremonies,
} from "../../src/auth/passkey-ceremonies.js";
import { androidOrigin, resolvePasskeyRp } from "../../src/auth/passkey-rp.js";
import { loadConfig } from "../../src/config.js";

const FP =
  "AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99";

describe("resolvePasskeyRp", () => {
  it("uses the lower-case host name as the RP id and the origin as the web origin", () => {
    expect(resolvePasskeyRp("https://SB.Example.com:8443/app", [], "auto")).toEqual({
      available: true,
      rpId: "sb.example.com",
      rpName: "SoundBucket",
      webOrigin: "https://sb.example.com:8443",
      origins: ["https://sb.example.com:8443"],
    });
  });

  it("turns an internationalised host into punycode", () => {
    const rp = resolvePasskeyRp("https://bücher.example", [], "auto");
    expect(rp.available && rp.rpId).toBe("xn--bcher-kva.example");
  });

  it("adds one Android origin per fingerprint", () => {
    const rp = resolvePasskeyRp("https://sb.example.com", [FP], "auto");
    const expected = `android:apk-key-hash:${Buffer.from(FP.replace(/:/g, ""), "hex").toString("base64url")}`;
    expect(androidOrigin(FP)).toBe(expected);
    expect(expected).not.toContain("=");
    expect(rp.available && rp.origins).toEqual(["https://sb.example.com", expected]);
  });

  it("allows plain http only on localhost", () => {
    expect(resolvePasskeyRp("http://localhost:5173", [], "auto")).toMatchObject({
      available: true,
      rpId: "localhost",
      webOrigin: "http://localhost:5173",
    });
    expect(resolvePasskeyRp("http://sb.lan", [], "auto")).toEqual({
      available: false,
      reason: "public_url_not_https",
    });
  });

  it("refuses IP addresses, a missing URL and SB_PASSKEYS=off", () => {
    expect(resolvePasskeyRp("https://192.168.1.10", [], "auto")).toEqual({
      available: false,
      reason: "public_url_is_ip",
    });
    expect(resolvePasskeyRp("https://[2001:db8::1]", [], "auto")).toEqual({
      available: false,
      reason: "public_url_is_ip",
    });
    expect(resolvePasskeyRp("http://10.0.0.5:8080", [], "auto")).toMatchObject({
      available: false,
    });
    expect(resolvePasskeyRp(undefined, [], "auto")).toEqual({
      available: false,
      reason: "no_public_url",
    });
    expect(resolvePasskeyRp("https://sb.example.com", [FP], "off")).toEqual({
      available: false,
      reason: "off",
    });
  });

  it("is resolved by loadConfig from SB_PASSKEYS", () => {
    const base = {
      SB_DATA_DIR: "/tmp/sb-passkey-config-test",
      SB_S3_ENDPOINT: "http://127.0.0.1:9",
      SB_S3_BUCKET: "media",
      SB_S3_ACCESS_KEY_ID: "x",
      SB_S3_SECRET_ACCESS_KEY: "y",
      SB_SECRET_KEY: "insecure-test-key-do-not-use-in-prod-0123456789",
      SB_BACKUP_TARGET: "local",
      SB_PUBLIC_URL: "https://sb.example.test/",
    };
    expect(loadConfig(base).passkeys).toMatchObject({ available: true, rpId: "sb.example.test" });
    expect(loadConfig({ ...base, SB_PASSKEYS: "off" }).passkeys).toEqual({
      available: false,
      reason: "off",
    });
    expect(
      loadConfig({ ...base, SB_PUBLIC_URL: "http://192.168.1.2:8080" }).passkeys,
    ).toMatchObject({ available: false });
    expect(() => loadConfig({ ...base, SB_PASSKEYS: "on" })).toThrow();
  });
});

describe("passkey ceremonies", () => {
  const make = () => {
    const clock = { t: 1_000 };
    return { clock, c: createPasskeyCeremonies(() => clock.t) };
  };
  const input = { purpose: "login" as const, challenge: "ch", userId: null, sessionId: null };

  it("is single use, even when the purpose was wrong", () => {
    const { c } = make();
    const a = c.create(input);
    expect(a.id.length).toBeGreaterThanOrEqual(43);
    expect(c.take(a.id, "login")?.challenge).toBe("ch");
    expect(c.take(a.id, "login")).toBeUndefined();
    const b = c.create(input);
    expect(c.take(b.id, "stepup")).toBeUndefined();
    expect(c.take(b.id, "login")).toBeUndefined();
  });

  it("expires after five minutes", () => {
    const { c, clock } = make();
    const a = c.create(input);
    const b = c.create(input);
    clock.t += CEREMONY_TTL_MS - 1;
    expect(c.take(a.id, "login")).toBeDefined();
    clock.t += 1;
    expect(c.take(b.id, "login")).toBeUndefined();
  });

  it("is capped, dropping expired then oldest entries", () => {
    const { c, clock } = make();
    const first = c.create(input);
    for (let i = 0; i < CEREMONY_LIMITS.login; i++) c.create(input);
    expect(c.size).toBeLessThanOrEqual(CEREMONY_LIMITS.login);
    expect(c.take(first.id, "login")).toBeUndefined();
    clock.t += CEREMONY_TTL_MS;
    c.create(input);
    expect(c.size).toBe(1);
  });
});
