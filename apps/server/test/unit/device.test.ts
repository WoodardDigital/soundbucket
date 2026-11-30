import { describe, expect, it } from "vitest";
import { deviceLabel } from "../../src/http/device.js";

const UA = {
  androidChrome:
    "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36",
  iphoneSafari:
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Mobile/15E148 Safari/604.1",
  iphoneChrome:
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/130.0.6723.37 Mobile/15E148 Safari/604.1",
  ipadSafari:
    "Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
  macSafari:
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15",
  winEdge:
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0",
  winChrome:
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
  linuxFirefox: "Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0",
  androidWebView:
    "Mozilla/5.0 (Linux; Android 14; Pixel 8 Build/AP1A; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/130.0.0.0 Mobile Safari/537.36",
};

describe("deviceLabel", () => {
  it.each([
    [UA.androidChrome, "Android Chrome 130"],
    [UA.iphoneSafari, "iPhone Safari 26"],
    [UA.iphoneChrome, "iPhone Chrome 130"],
    [UA.ipadSafari, "iPad Safari 18"],
    [UA.macSafari, "macOS Safari 18"],
    [UA.winEdge, "Windows Edge 131"],
    [UA.winChrome, "Windows Chrome 130"],
    [UA.linuxFirefox, "Linux Firefox 133"],
  ])("%s", (ua, label) => {
    expect(deviceLabel(ua)).toBe(label);
  });

  it("says unknown for a missing or empty User-Agent", () => {
    expect(deviceLabel(undefined)).toBe("unknown");
    expect(deviceLabel(null)).toBe("unknown");
    expect(deviceLabel("")).toBe("unknown");
    expect(deviceLabel("   ")).toBe("unknown");
  });

  it("falls back to the product name for non-browsers", () => {
    expect(deviceLabel("curl/8.5.0")).toBe("curl 8");
    expect(deviceLabel("SomeBot")).toBe("SomeBot");
  });

  it("stays short and never echoes the raw User-Agent", () => {
    const long = `Mozilla/5.0 (Linux; Android 14; secret-device-name-${"x".repeat(5000)}) Chrome/130.0.0.0`;
    const label = deviceLabel(long);
    expect(label.length).toBeLessThanOrEqual(40);
    expect(label).not.toContain("secret");
    expect(deviceLabel(`${"a".repeat(300)}/1`).length).toBeLessThanOrEqual(40);
  });

  it("reads an Android WebView as the Chrome it embeds", () => {
    expect(deviceLabel(UA.androidWebView)).toBe("Android Chrome 130");
  });
});
