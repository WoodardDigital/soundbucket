import { describe, expect, it } from "vitest";
import { createAuthRateLimiters, loginPairKey, RateLimiter } from "../../src/auth/rate-limit.js";

function make(limit = 3, windowMs = 10_000, maxKeys = 100) {
  const clock = { t: 1_000_000 };
  const rl = new RateLimiter({ limit, windowMs, maxKeys, now: () => clock.t });
  return { rl, clock };
}

describe("RateLimiter", () => {
  it("allows `limit` hits per window then refuses with retryAfter", () => {
    const { rl, clock } = make();
    for (let i = 0; i < 3; i++) expect(rl.hit("a")).toEqual({ allowed: true, retryAfterSec: 0 });
    clock.t += 4_000;
    expect(rl.hit("a")).toEqual({ allowed: false, retryAfterSec: 6 });
    clock.t += 5_500;
    expect(rl.hit("a")).toEqual({ allowed: false, retryAfterSec: 1 });
  });

  it("starts a new window after it elapses", () => {
    const { rl, clock } = make();
    for (let i = 0; i < 4; i++) rl.hit("a");
    clock.t += 10_000;
    expect(rl.hit("a").allowed).toBe(true);
  });

  it("keys are independent", () => {
    const { rl } = make(1);
    expect(rl.hit("a").allowed).toBe(true);
    expect(rl.hit("a").allowed).toBe(false);
    expect(rl.hit("b").allowed).toBe(true);
  });

  it("check peeks without consuming (failure-counting pattern)", () => {
    const { rl } = make(2);
    for (let i = 0; i < 5; i++) expect(rl.check("a").allowed).toBe(true);
    rl.hit("a");
    expect(rl.check("a").allowed).toBe(true);
    rl.hit("a");
    const r = rl.check("a");
    expect(r.allowed).toBe(false);
    expect(r.retryAfterSec).toBeGreaterThan(0);
  });

  it("reset clears a key", () => {
    const { rl } = make(1);
    rl.hit("a");
    rl.reset("a");
    expect(rl.check("a").allowed).toBe(true);
  });

  it("evicts expired keys and stays bounded", () => {
    const { rl, clock } = make(3, 10_000, 50);
    for (let i = 0; i < 40; i++) rl.hit(`k${i}`);
    expect(rl.size).toBe(40);
    clock.t += 10_000;
    rl.hit("fresh");
    expect(rl.size).toBe(1);
    for (let i = 0; i < 500; i++) rl.hit(`flood${i}`);
    expect(rl.size).toBeLessThanOrEqual(50);
  });
});

describe("auth limiters", () => {
  it("login: 10 failures per (ip, username), 50 per ip, 15 minutes", () => {
    const clock = { t: 0 };
    const l = createAuthRateLimiters(() => clock.t);
    const key = loginPairKey("1.2.3.4", " Alice ");
    expect(key).toBe(loginPairKey("1.2.3.4", "alice"));
    for (let i = 0; i < 10; i++) l.loginPair.hit(key);
    expect(l.loginPair.check(key).allowed).toBe(false);
    expect(l.loginPair.check(loginPairKey("1.2.3.4", "bob")).allowed).toBe(true);
    expect(l.loginPair.check(key).retryAfterSec).toBe(900);
    for (let i = 0; i < 50; i++) l.loginIp.hit("1.2.3.4");
    expect(l.loginIp.check("1.2.3.4").allowed).toBe(false);
    clock.t += 15 * 60_000;
    expect(l.loginIp.check("1.2.3.4").allowed).toBe(true);
    expect(l.loginPair.check(key).allowed).toBe(true);
  });
});
