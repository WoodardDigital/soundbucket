/**
 * What an explicit sign-out forgets on this device: the covers this account browsed and the
 * per-account caches kept in memory. Downloads (and their pinned covers) stay, as designed; queued
 * progress, bookmarks and plays stay too, tagged with their account, and are sent only when that
 * account signs in again.
 */
import { clearBooksCache } from "./books-cache";
import { clearPagedCache } from "./music/paged.svelte";
import { clearBrowseCovers } from "./offline/covers";
import { progressStore } from "./progress.svelte";
import {
  bookSearches,
  musicSearches,
  podcastSearches,
  requestSearches,
  sermonSearches,
} from "./search-cache";
import { bookmarkStore } from "./sync-runtime.svelte";

export async function forgetSignedOutUser(): Promise<void> {
  clearBooksCache();
  clearPagedCache();
  for (const c of [bookSearches, musicSearches, podcastSearches, requestSearches, sermonSearches])
    c.clear();
  progressStore.clear();
  bookmarkStore.clear();
  await clearBrowseCovers();
}
