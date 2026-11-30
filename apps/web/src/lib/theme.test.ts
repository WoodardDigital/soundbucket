import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { choiceFromPrefs, readStoredChoice, THEME_STORAGE_KEY, theme } from "./theme.svelte";

beforeEach(() => {
  localStorage.clear();
  delete document.documentElement.dataset.theme;
  delete document.documentElement.dataset.scheme;
  document.head.innerHTML = `
    <meta name="theme-color" content="#0F1014" />
    <meta name="color-scheme" content="dark" />`;
  theme.adopt({ theme: "modern", scheme: "system" });
  theme.systemDark = true;
});
afterEach(() => {
  localStorage.clear();
});

describe("choiceFromPrefs", () => {
  it("defaults to the Modern theme and the device scheme", () => {
    expect(choiceFromPrefs({})).toEqual({ theme: "modern", scheme: "system" });
    expect(choiceFromPrefs({ theme: "classic", classicScheme: "light" })).toEqual({
      theme: "classic",
      scheme: "light",
    });
  });
});

describe("readStoredChoice", () => {
  it("falls back to Modern when nothing usable is stored", () => {
    expect(readStoredChoice()).toEqual({ theme: "modern", scheme: "system" });
    localStorage.setItem(THEME_STORAGE_KEY, "{oops");
    expect(readStoredChoice()).toEqual({ theme: "modern", scheme: "system" });
    localStorage.setItem(THEME_STORAGE_KEY, JSON.stringify({ theme: "radio", scheme: "auto" }));
    expect(readStoredChoice()).toEqual({ theme: "modern", scheme: "system" });
  });

  it("maps the id saved before the rename to Classic", () => {
    localStorage.setItem(THEME_STORAGE_KEY, JSON.stringify({ theme: "gmusic", scheme: "light" }));
    expect(readStoredChoice()).toEqual({ theme: "classic", scheme: "light" });
    localStorage.setItem(THEME_STORAGE_KEY, JSON.stringify({ theme: "spotify", scheme: "dark" }));
    expect(readStoredChoice()).toEqual({ theme: "modern", scheme: "dark" });
  });

  it("reads the copy paint() saved", () => {
    localStorage.setItem(THEME_STORAGE_KEY, JSON.stringify({ theme: "classic", scheme: "dark" }));
    expect(readStoredChoice()).toEqual({ theme: "classic", scheme: "dark" });
  });
});

describe("theme store", () => {
  it("resolves system against the device scheme", () => {
    theme.adopt({ theme: "classic", scheme: "system" });
    theme.systemDark = false;
    expect(theme.resolved).toBe("light");
    theme.systemDark = true;
    expect(theme.resolved).toBe("dark");
    theme.adopt({ theme: "classic", scheme: "light" });
    theme.systemDark = true;
    expect(theme.resolved).toBe("light");
  });

  it("paints the Classic scheme, the metas and the stored copy", () => {
    theme.adopt({ theme: "classic", scheme: "light" });
    theme.paint();
    const root = document.documentElement;
    expect(root.dataset.theme).toBe("classic");
    expect(root.dataset.scheme).toBe("light");
    expect(document.querySelector('meta[name="theme-color"]')?.getAttribute("content")).toBe(
      "#c2570c",
    );
    expect(document.querySelector('meta[name="color-scheme"]')?.getAttribute("content")).toBe(
      "light",
    );
    expect(JSON.parse(localStorage.getItem(THEME_STORAGE_KEY) ?? "null")).toEqual({
      theme: "classic",
      scheme: "light",
    });
  });

  it("paints Modern without a scheme attribute", () => {
    theme.adopt({ theme: "classic", scheme: "dark" });
    theme.paint();
    theme.adopt({ theme: "modern", scheme: "dark" });
    theme.paint();
    const root = document.documentElement;
    expect(root.dataset.theme).toBe("modern");
    expect(root.dataset.scheme).toBeUndefined();
    expect(document.querySelector('meta[name="theme-color"]')?.getAttribute("content")).toBe(
      "#0f1014",
    );
    expect(document.querySelector('meta[name="color-scheme"]')?.getAttribute("content")).toBe(
      "dark",
    );
  });
});
