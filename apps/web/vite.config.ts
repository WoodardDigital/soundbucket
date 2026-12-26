import { fileURLToPath } from "node:url";
import adapter from "@sveltejs/adapter-static";
import { sveltekit } from "@sveltejs/kit/vite";
import type { Plugin } from "vite";
import { defineConfig } from "vitest/config";
import { onlineOnlyFiles, type PlanChunk } from "./src/lib/offline/precache-plan.ts";

const PRECACHE_SKIP = "virtual:sb-precache-skip";

/**
 * Hands the service worker the build files it should not precache (admin, upload, Drive and setup
 * route chunks; see src/lib/offline/precache-plan.ts). SvelteKit builds the client before the
 * worker, so the list from the client bundle is ready when the worker imports the virtual module.
 * Outside a build (dev, tests) the list is empty.
 */
function precacheSkip(): Plugin {
  let skip: string[] = [];
  return {
    name: "sb-precache-skip",
    resolveId(id) {
      return id === PRECACHE_SKIP ? `\0${PRECACHE_SKIP}` : undefined;
    },
    load(id) {
      return id === `\0${PRECACHE_SKIP}` ? `export default ${JSON.stringify(skip)};` : undefined;
    },
    generateBundle(_opts, bundle) {
      if (this.environment?.name !== "client") return;
      const chunks: PlanChunk[] = [];
      for (const out of Object.values(bundle)) {
        if (out.type !== "chunk") continue;
        const meta = (out as { viteMetadata?: { importedCss?: Set<string> } }).viteMetadata;
        chunks.push({
          fileName: out.fileName,
          isEntry: out.isEntry,
          moduleIds: out.moduleIds,
          imports: out.imports,
          dynamicImports: out.dynamicImports,
          css: [...(meta?.importedCss ?? [])],
        });
      }
      skip = onlineOnlyFiles(chunks);
    },
  };
}

export default defineConfig({
  plugins: [
    precacheSkip(),
    sveltekit({
      adapter: adapter({ pages: "build", assets: "build", fallback: "index.html", strict: false }),
    }),
  ],
  server: {
    proxy: {
      "/api": { target: "http://localhost:8080", changeOrigin: false },
      "/healthz": "http://localhost:8080",
    },
  },
  resolve: {
    alias: { $lib: fileURLToPath(new URL("./src/lib", import.meta.url)) },
    conditions: process.env.VITEST ? ["browser"] : undefined,
  },
  test: {
    environment: "jsdom",
    include: ["src/**/*.test.ts"],
    setupFiles: ["src/test-setup.ts"],
    css: false,
  },
});
