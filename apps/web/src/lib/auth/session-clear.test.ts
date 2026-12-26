import { describe, expect, it } from "vitest";
import { session } from "./session.svelte";

describe("session.clear", () => {
  it("forgets the offline user too, so nothing is queued under them while signed out", () => {
    session.offlineUser = { id: "uA", username: "a", displayName: null };
    expect(session.userId).toBe("uA");
    session.clear();
    expect(session.userId).toBeNull();
    expect(session.offlineUser).toBeNull();
  });
});
