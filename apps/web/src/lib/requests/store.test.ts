import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ requestsConfig: vi.fn(), requests: vi.fn() }));
vi.mock("$lib/api/client", async (orig) => ({
  ...(await orig<typeof import("$lib/api/client")>()),
  api: h,
}));

import { cfg, req } from "../testing/request-fixtures";
import { badgeText, readSeen, requestsStore, writeSeen } from "./store.svelte";

beforeEach(() => {
  vi.clearAllMocks();
  requestsStore.reset();
  localStorage.clear();
});

describe("requestsStore", () => {
  it("is off until the config says enabled and canRequest", async () => {
    expect(requestsStore.canRequest).toBe(false);
    h.requestsConfig.mockResolvedValue(cfg({ enabled: false, canRequest: false }));
    await requestsStore.load();
    expect(requestsStore.canRequest).toBe(false);
    expect(requestsStore.enabled).toBe(false);
    requestsStore.reset();
    h.requestsConfig.mockResolvedValue(cfg({ canRequest: false }));
    await requestsStore.load();
    expect(requestsStore.enabled).toBe(true);
    expect(requestsStore.canRequest).toBe(false);
    requestsStore.reset();
    h.requestsConfig.mockResolvedValue(cfg());
    await requestsStore.load();
    expect(requestsStore.canRequest).toBe(true);
  });

  it("stays off and does not throw when the config call fails", async () => {
    h.requestsConfig.mockRejectedValue(new Error("boom"));
    await requestsStore.load();
    expect(requestsStore.canRequest).toBe(false);
    expect(requestsStore.canApprove).toBe(false);
  });

  it("reads the config once, and again with force", async () => {
    h.requestsConfig.mockResolvedValue(cfg());
    await requestsStore.load();
    await requestsStore.load();
    expect(h.requestsConfig).toHaveBeenCalledTimes(1);
    await requestsStore.load(true);
    expect(h.requestsConfig).toHaveBeenCalledTimes(2);
  });

  it("counts ready requests since the last time My requests was opened", async () => {
    h.requestsConfig.mockResolvedValue(cfg());
    writeSeen("u1", 1000);
    h.requests.mockResolvedValue({
      requests: [
        req({ id: "a", status: "available", availableAt: 500 }),
        req({ id: "b", status: "available", availableAt: 2000 }),
        req({ id: "c", status: "available", availableAt: 3000 }),
      ],
      nextCursor: null,
    });
    await requestsStore.loadBadges("u1");
    expect(requestsStore.availableCount).toBe(2);
    expect(h.requests).toHaveBeenCalledWith({ mine: true, status: "available", limit: 50 });
  });

  it("counts waiting requests for approvers only", async () => {
    h.requestsConfig.mockResolvedValue(cfg({ canRequest: false, canApprove: true }));
    h.requests.mockResolvedValue({ requests: [req(), req({ id: "r2" })], nextCursor: "x" });
    await requestsStore.loadBadges("u1");
    expect(requestsStore.pendingCount).toBe(2);
    expect(requestsStore.pendingMore).toBe(true);
    expect(h.requests).toHaveBeenCalledTimes(1);
    expect(h.requests).toHaveBeenCalledWith({ status: "pending_approval", limit: 100 });
  });

  it("makes no list calls when requests are off", async () => {
    h.requestsConfig.mockResolvedValue(cfg({ enabled: false, canRequest: false }));
    await requestsStore.loadBadges("u1");
    expect(h.requests).not.toHaveBeenCalled();
  });

  it("uses up a slot, never below zero, and leaves admins' null alone", async () => {
    h.requestsConfig.mockResolvedValue(cfg({ remainingToday: 1 }));
    await requestsStore.load();
    requestsStore.used();
    requestsStore.used();
    expect(requestsStore.config?.remainingToday).toBe(0);
    requestsStore.reset();
    h.requestsConfig.mockResolvedValue(cfg({ remainingToday: null }));
    await requestsStore.load();
    requestsStore.used();
    expect(requestsStore.config?.remainingToday).toBeNull();
  });
});

describe("last seen", () => {
  it("survives storage that throws", () => {
    const get = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("denied");
    });
    const set = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("denied");
    });
    expect(readSeen("u1")).toBe(0);
    expect(() => writeSeen("u1")).not.toThrow();
    get.mockRestore();
    set.mockRestore();
  });

  it("is kept per user", () => {
    writeSeen("u1", 5);
    expect(readSeen("u1")).toBe(5);
    expect(readSeen("u2")).toBe(0);
  });
});

describe("badgeText", () => {
  it("adds a plus when there is more", () => {
    expect(badgeText(3)).toBe("3");
    expect(badgeText(100, true)).toBe("100+");
  });
});
