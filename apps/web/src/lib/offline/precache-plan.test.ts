import { describe, expect, it } from "vitest";
import { onlineOnlyFiles, type PlanChunk, shouldPrecache } from "./precache-plan";

const chunk = (fileName: string, o: Partial<PlanChunk> = {}): PlanChunk => ({
  fileName,
  isEntry: false,
  moduleIds: [],
  imports: [],
  dynamicImports: [],
  css: [],
  ...o,
});
const root = "/repo/apps/web/src/routes";

/** A small SvelteKit-shaped build: app entry, layout, home, admin, Drive and a lazy overlay. */
const bundle: PlanChunk[] = [
  chunk("_app/immutable/entry/app.A.js", {
    isEntry: true,
    imports: ["_app/immutable/chunks/shared.js"],
    dynamicImports: [
      "_app/immutable/nodes/0.L.js",
      "_app/immutable/nodes/2.H.js",
      "_app/immutable/nodes/3.AD.js",
      "_app/immutable/nodes/18.DR.js",
    ],
  }),
  chunk("_app/immutable/nodes/0.L.js", {
    isEntry: true,
    moduleIds: [`${root}/+layout.svelte`],
    imports: ["_app/immutable/chunks/shared.js"],
    dynamicImports: ["_app/immutable/chunks/PlayerOverlay.js"],
    css: ["_app/immutable/assets/0.css"],
  }),
  chunk("_app/immutable/nodes/2.H.js", {
    isEntry: true,
    moduleIds: [`${root}/+page.svelte`],
    imports: ["_app/immutable/chunks/shared.js", "_app/immutable/chunks/both.js"],
  }),
  chunk("_app/immutable/nodes/3.AD.js", {
    isEntry: true,
    moduleIds: [`${root}/admin/+page.svelte`, `${root}/admin/+page.svelte?svelte&type=style`],
    imports: ["_app/immutable/chunks/adminOnly.js", "_app/immutable/chunks/both.js"],
    css: ["_app/immutable/assets/3.css"],
  }),
  chunk("_app/immutable/nodes/18.DR.js", {
    isEntry: true,
    moduleIds: [`${root}/library/drive/connect/+page.svelte`],
    dynamicImports: ["_app/immutable/chunks/picker.js"],
  }),
  chunk("_app/immutable/chunks/shared.js"),
  chunk("_app/immutable/chunks/both.js"),
  chunk("_app/immutable/chunks/adminOnly.js", { css: ["_app/immutable/assets/adminOnly.css"] }),
  chunk("_app/immutable/chunks/picker.js"),
  chunk("_app/immutable/chunks/PlayerOverlay.js", { css: ["_app/immutable/assets/po.css"] }),
];

describe("precache plan", () => {
  it("leaves out the online-only pages and what only they use", () => {
    expect(onlineOnlyFiles(bundle)).toEqual([
      "_app/immutable/assets/3.css",
      "_app/immutable/assets/adminOnly.css",
      "_app/immutable/chunks/adminOnly.js",
      "_app/immutable/chunks/picker.js",
      "_app/immutable/nodes/18.DR.js",
      "_app/immutable/nodes/3.AD.js",
    ]);
  });

  it("keeps lazily imported chunks of other pages (player overlays work offline)", () => {
    const skip = onlineOnlyFiles(bundle);
    expect(skip).not.toContain("_app/immutable/chunks/PlayerOverlay.js");
    expect(skip).not.toContain("_app/immutable/assets/po.css");
    expect(skip).not.toContain("_app/immutable/chunks/both.js");
  });

  it("a page that only starts with an online-only name is not online only", () => {
    const b = [
      chunk("_app/immutable/nodes/9.S.js", {
        isEntry: true,
        moduleIds: [`${root}/library/shares/+page.svelte`, `${root}/admins-guide/+page.svelte`],
      }),
    ];
    expect(onlineOnlyFiles(b)).toEqual([]);
  });

  it("shouldPrecache drops rare font subsets and online-only files", () => {
    const skip = new Set(["_app/immutable/nodes/3.AD.js"]);
    expect(shouldPrecache("_app/immutable/nodes/3.AD.js", skip)).toBe(false);
    expect(shouldPrecache("/_app/immutable/nodes/3.AD.js", skip)).toBe(false);
    expect(shouldPrecache("_app/immutable/nodes/2.H.js", skip)).toBe(true);
    expect(shouldPrecache("_app/immutable/assets/inter-latin-wght-normal.abc.woff2", skip)).toBe(
      true,
    );
    for (const sub of ["cyrillic", "cyrillic-ext", "greek", "vietnamese", "latin-ext", "math"]) {
      expect(
        shouldPrecache(`_app/immutable/assets/roboto-${sub}-wght-normal.abc.woff2`, skip),
        sub,
      ).toBe(false);
    }
  });
});
