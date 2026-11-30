import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { installPrompt } from "$lib/install.svelte";
import Install from "./+page.svelte";

const IPHONE =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1";
const IPAD_DESKTOP_MODE =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15";
const ANDROID =
  "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Mobile Safari/537.36";
const CHROME_DESKTOP =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36";
const SAFARI_MAC =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15";

/** Pretend to be a browser: user agent, platform, touch points and display mode. */
function becomeDevice(opts: {
  ua: string;
  platform?: string;
  touch?: number;
  standalone?: boolean;
}) {
  Object.defineProperty(navigator, "userAgent", { value: opts.ua, configurable: true });
  Object.defineProperty(navigator, "platform", { value: opts.platform ?? "", configurable: true });
  Object.defineProperty(navigator, "maxTouchPoints", {
    value: opts.touch ?? 0,
    configurable: true,
  });
  window.matchMedia = vi.fn((q: string) => ({
    matches: opts.standalone === true && q === "(display-mode: standalone)",
    media: q,
    addEventListener() {},
    removeEventListener() {},
  })) as unknown as typeof window.matchMedia;
}

function resetDevice() {
  for (const k of ["userAgent", "platform", "maxTouchPoints"] as const) {
    delete (navigator as unknown as Record<string, unknown>)[k];
  }
  delete (window as unknown as Record<string, unknown>).matchMedia;
}

/** Fire the browser's install event, with a prompt() the test can see. */
function offerInstall(outcome: "accepted" | "dismissed" = "accepted") {
  const ev = new Event("beforeinstallprompt", { cancelable: true }) as Event & {
    prompt: () => Promise<void>;
    userChoice: Promise<{ outcome: string; platform: string }>;
  };
  ev.prompt = vi.fn(async () => {});
  ev.userChoice = Promise.resolve({ outcome, platform: "web" });
  window.dispatchEvent(ev);
  return ev;
}

beforeAll(() => {
  installPrompt.start(window);
});
beforeEach(() => {
  installPrompt.deferred = null;
});
afterEach(() => {
  cleanup();
  resetDevice();
});

describe("Install the app page", () => {
  it("puts the iPhone steps first, with Android and computer under Other devices", () => {
    becomeDevice({ ua: IPHONE, platform: "iPhone" });
    render(Install);
    const card = screen.getByTestId("platform-card");
    expect(card).toHaveTextContent("On iPhone or iPad");
    expect(card).toHaveTextContent("Add to Home Screen");
    expect(card).toHaveTextContent("Open as Web App");
    expect(card).toHaveTextContent("offline downloads");
    expect(screen.getByText("Other devices")).toBeInTheDocument();
    const others = document.querySelectorAll("details.other summary");
    expect([...others].map((s) => s.textContent?.trim())).toEqual(["Android", "Computer"]);
    expect(screen.queryByTestId("installed-card")).toBeNull();
  });

  it("treats an iPad in desktop mode as iPhone and iPad", () => {
    becomeDevice({ ua: IPAD_DESKTOP_MODE, platform: "MacIntel", touch: 5 });
    render(Install);
    expect(screen.getByTestId("platform-card")).toHaveTextContent("On iPhone or iPad");
    expect(screen.getByTestId("platform-card")).toHaveTextContent("Add to Home Screen");
  });

  it("shows Android steps with the ⋮ menu when no install prompt was offered", () => {
    becomeDevice({ ua: ANDROID, platform: "Linux armv8l" });
    render(Install);
    const card = screen.getByTestId("platform-card");
    expect(card).toHaveTextContent("On Android");
    expect(card).toHaveTextContent("Install app");
    expect(screen.queryByTestId("install-button")).toBeNull();
  });

  it("leads with the native app via Obtainium on Android, with this server's address", () => {
    becomeDevice({ ua: ANDROID, platform: "Linux armv8l" });
    render(Install);
    const app = screen.getByTestId("android-app");
    expect(app).toHaveTextContent("Obtainium");
    expect(app).toHaveTextContent("https://github.com/WoodardDigital/soundbucket");
    expect(app).toHaveTextContent(location.origin);
    expect(screen.getByTestId("obtainium-add")).toHaveAttribute(
      "href",
      "obtainium://add/https://github.com/WoodardDigital/soundbucket",
    );
    // the web app stays as the alternative
    expect(screen.getByTestId("platform-card")).toHaveTextContent("Or install the web app");
  });

  it("shows the Android app steps under Other devices without the Obtainium deep link", () => {
    becomeDevice({ ua: IPHONE });
    render(Install);
    expect(screen.getByTestId("android-app")).toHaveTextContent("Add app");
    expect(screen.queryByTestId("obtainium-add")).toBeNull();
  });

  it("shows Safari's File menu note on a Mac", () => {
    becomeDevice({ ua: SAFARI_MAC, platform: "MacIntel" });
    render(Install);
    expect(screen.getByTestId("platform-card")).toHaveTextContent("File → Add to Dock");
  });

  it("shows the installed card first when already running as an app", () => {
    becomeDevice({ ua: ANDROID, standalone: true });
    render(Install);
    expect(screen.getByTestId("installed-card")).toHaveTextContent(
      "You're using the installed app",
    );
  });

  it("shows the Install button only when a browser prompt is saved, and calls prompt()", async () => {
    becomeDevice({ ua: ANDROID });
    render(Install);
    expect(screen.queryByTestId("install-button")).toBeNull();

    const ev = offerInstall("accepted");
    const button = await screen.findByTestId("install-button");
    expect(button).toHaveTextContent("Install SoundBucket");
    expect(ev.defaultPrevented).toBe(true);

    await fireEvent.click(button);
    await waitFor(() => expect(ev.prompt).toHaveBeenCalledTimes(1));
  });

  it("offers the Install button on desktop Chrome when a prompt is saved", async () => {
    becomeDevice({ ua: CHROME_DESKTOP, platform: "Win32" });
    render(Install);
    expect(screen.getByTestId("platform-card")).toHaveTextContent("install icon");
    offerInstall();
    expect(await screen.findByTestId("install-button")).toBeInTheDocument();
    expect(screen.getByTestId("platform-card")).not.toHaveTextContent("install icon");
  });
});
