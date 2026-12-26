// The app keeps copies of a few runtime values from @soundbucket/api (see shared.ts). The test may
// import the package itself: test code is never shipped.
import * as pkg from "@soundbucket/api";
import { describe, expect, it } from "vitest";
import * as local from "./shared";

describe("shared.ts matches @soundbucket/api", () => {
  it("constants", () => {
    expect(local.HOME_MAX_ROWS).toBe(pkg.HOME_MAX_ROWS);
    expect(local.HOME_MAX_PINS).toBe(pkg.HOME_MAX_PINS);
    expect(local.HOME_MAX_LIMIT).toBe(pkg.HOME_MAX_LIMIT);
    expect(local.ROW_DEFAULT_LIMIT).toEqual(pkg.ROW_DEFAULT_LIMIT);
    expect(local.ROW_DEFAULT_TITLE).toEqual(pkg.ROW_DEFAULT_TITLE);
    expect(local.VIEW_TITLE).toEqual(pkg.VIEW_TITLE);
    expect(local.YOUTUBE_TOS_TEXT).toBe(pkg.YOUTUBE_TOS_TEXT);
    expect([...local.ADMIN_OAUTH_SCOPES]).toEqual([...pkg.ADMIN_OAUTH_SCOPES]);
  });

  it("functions", () => {
    expect(local.defaultHomeLayout()).toEqual(pkg.defaultHomeLayout());
    for (const scope of pkg.OAUTH_SCOPES) {
      expect(local.isAdminScope(scope), scope).toBe(pkg.isAdminScope(scope));
    }
    const pins: pkg.Pin[] = [
      { type: "liked" },
      { type: "view", view: "music_albums" },
      { type: "album", id: "a1" },
    ];
    for (const p of pins) expect(local.pinKey(p)).toBe(pkg.pinKey(p));
    for (const raw of [
      { theme: "spotify" },
      { theme: "gmusic", gmusicScheme: "dark" },
      { theme: "classic", classicScheme: "light", gmusicScheme: "dark" },
      {},
      null,
      [1],
    ]) {
      expect(local.normalizeLegacyPreferences(raw)).toEqual(pkg.normalizeLegacyPreferences(raw));
    }
  });
});
