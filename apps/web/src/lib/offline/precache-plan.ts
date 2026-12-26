/**
 * Which build files the service worker leaves out of its precache. Pure, so the Vite config (which
 * computes the list from the client build) and the worker (which applies it) share it, and tests can
 * run it on a fake bundle.
 *
 * Admin, upload, Drive and setup pages need the server anyway, so their route chunks (and the chunks
 * and styles only they use) are fetched on demand instead of on install. Everything any other page
 * can reach, including chunks loaded with `import()` such as the player overlays, stays precached so
 * it works offline.
 */

/** Route folders whose pages are online only. */
export const ONLINE_ONLY_ROUTES = [
  "admin",
  "library/admin",
  "library/drive",
  "library/upload",
  "setup",
] as const;

/** Font subsets never precached: the browser fetches them only when a title needs those letters. */
const SKIPPED_FONT = /-(cyrillic|greek|vietnamese|latin-ext|math|symbols)(-ext)?-wght-/;

export interface PlanChunk {
  fileName: string;
  isEntry: boolean;
  moduleIds: readonly string[];
  imports: readonly string[];
  dynamicImports: readonly string[];
  /** CSS files this chunk loads. */
  css: readonly string[];
}

const ROUTE_FILE = new RegExp(
  `/src/routes/(?:${ONLINE_ONLY_ROUTES.map((r) => r.replace("/", "\\/")).join("|")})/(?:.*/)?\\+(?:page|layout)(?:\\.svelte|\\.ts|\\.js)(?:\\?|$)`,
);

/** A SvelteKit route node chunk that belongs to an online-only page. */
function onlineOnlyNode(c: PlanChunk): boolean {
  return (
    /\/nodes\/\d+\.[^/]*\.js$/.test(c.fileName) && c.moduleIds.some((id) => ROUTE_FILE.test(id))
  );
}

/**
 * JS and CSS files that only online-only pages reach. Roots are every entry chunk except those
 * pages' nodes; static and dynamic imports are followed, never into an online-only node.
 */
export function onlineOnlyFiles(chunks: readonly PlanChunk[]): string[] {
  const byName = new Map(chunks.map((c) => [c.fileName, c]));
  const skipNodes = new Set(chunks.filter(onlineOnlyNode).map((c) => c.fileName));
  const kept = new Set<string>();
  const keptCss = new Set<string>();
  const visit = (name: string) => {
    if (kept.has(name) || skipNodes.has(name)) return;
    const c = byName.get(name);
    if (!c) return;
    kept.add(name);
    for (const css of c.css) keptCss.add(css);
    for (const i of c.imports) visit(i);
    for (const i of c.dynamicImports) visit(i);
  };
  for (const c of chunks) if (c.isEntry) visit(c.fileName);
  const out = new Set<string>();
  for (const c of chunks) {
    if (!kept.has(c.fileName)) out.add(c.fileName);
    for (const css of c.css) if (!keptCss.has(css)) out.add(css);
  }
  return [...out].sort();
}

/** Whether the worker precaches a build file (`path` as in `$app/manifest`'s `immutable`). */
export function shouldPrecache(path: string, onlineOnly: ReadonlySet<string>): boolean {
  const p = path.replace(/^\//, "");
  return !SKIPPED_FONT.test(p) && !onlineOnly.has(p);
}
