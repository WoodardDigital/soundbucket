import { describe, expect, it, vi } from "vitest";
import { desktopBrowser, detectPlatform, isStandalone } from "./install-platform";

const IPHONE_SAFARI =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1";
const IPAD_OS_DESKTOP_MODE =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15";
const ANDROID_CHROME =
  "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Mobile Safari/537.36";
const WINDOWS_CHROME =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36";
const MAC_SAFARI =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15";
const MAC_FIREFOX =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 14.5; rv:127.0) Gecko/20100101 Firefox/127.0";

describe("detectPlatform", () => {
  it("finds an iPhone from its user agent", () => {
    expect(detectPlatform({ userAgent: IPHONE_SAFARI, platform: "iPhone" })).toBe("ios");
  });

  it("finds an iPad that asks for the desktop site (reports as a touch Mac)", () => {
    expect(
      detectPlatform({ userAgent: IPAD_OS_DESKTOP_MODE, platform: "MacIntel", maxTouchPoints: 5 }),
    ).toBe("ios");
  });

  it("does not call a real Mac ios, even though it is a Mac", () => {
    expect(detectPlatform({ userAgent: MAC_SAFARI, platform: "MacIntel", maxTouchPoints: 0 })).toBe(
      "desktop",
    );
  });

  it("finds Android, from the user agent or from userAgentData", () => {
    expect(detectPlatform({ userAgent: ANDROID_CHROME, platform: "Linux armv8l" })).toBe("android");
    expect(detectPlatform({ userAgent: "Mozilla/5.0", uaDataPlatform: "Android" })).toBe("android");
  });

  it("treats Windows and Linux desktops as desktop", () => {
    expect(detectPlatform({ userAgent: WINDOWS_CHROME, platform: "Win32" })).toBe("desktop");
    expect(detectPlatform({ userAgent: "Mozilla/5.0 (X11; Linux x86_64)" })).toBe("desktop");
  });
});

describe("desktopBrowser", () => {
  it("tells Safari and Firefox apart from Chrome and Edge", () => {
    expect(desktopBrowser(MAC_SAFARI)).toBe("safari");
    expect(desktopBrowser(MAC_FIREFOX)).toBe("firefox");
    expect(desktopBrowser(WINDOWS_CHROME)).toBe("chromium");
    expect(desktopBrowser(`${WINDOWS_CHROME} Edg/126.0`)).toBe("chromium");
  });
});

describe("isStandalone", () => {
  it("is true when the display-mode query matches", () => {
    const matchMedia = vi.fn((q: string) => ({ matches: q === "(display-mode: standalone)" }));
    expect(isStandalone({ matchMedia })).toBe(true);
    expect(matchMedia).toHaveBeenCalledWith("(display-mode: standalone)");
  });

  it("is true on iOS home-screen apps, which set navigator.standalone", () => {
    expect(isStandalone({ navigator: { standalone: true } })).toBe(true);
  });

  it("is false in a normal browser tab", () => {
    expect(
      isStandalone({ matchMedia: () => ({ matches: false }), navigator: { standalone: false } }),
    ).toBe(false);
    expect(isStandalone({})).toBe(false);
    expect(isStandalone(undefined)).toBe(false);
  });
});
