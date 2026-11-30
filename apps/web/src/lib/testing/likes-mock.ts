/**
 * A stand-in for `lib/music/likes.svelte` in page and component tests that only care which like
 * action a control calls. Not reactive: set `fakeLikes.liked` before rendering. Use as
 * `vi.mock("$lib/music/likes.svelte", async () => (await import("$lib/testing/likes-mock")).likesModule)`.
 */
import { vi } from "vitest";

export const fakeLikes = {
  liked: new Set<string>(),
  canEdit: true,
  loaded: true,
  has(id: string): boolean {
    return this.liked.has(id);
  },
  toggle: vi.fn(async (_id: string) => true),
  setMany: vi.fn(
    async (
      _ids: string[],
      _liked: boolean,
    ): Promise<{ changed: number; skipped: number } | null> => ({
      changed: 1,
      skipped: 0,
    }),
  ),
  ensureLoaded: vi.fn(async () => {}),
  refresh: vi.fn(async () => {}),
  /** Back to "nothing liked, online" with fresh spies. */
  reset(): void {
    this.liked = new Set();
    this.canEdit = true;
    this.toggle.mockClear();
    this.setMany.mockClear();
  },
};

export const likesModule = {
  LIKES_OFFLINE_HINT: "Liking songs needs a connection.",
  likes: fakeLikes,
};
