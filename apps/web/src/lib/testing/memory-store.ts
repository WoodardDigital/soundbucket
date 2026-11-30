import type { MusicStore } from "../player/music-engine.svelte";

/** An in-memory stand-in for the music engine's localStorage store. */
export function memoryStore(init: Record<string, string> = {}): MusicStore & {
  data: Map<string, string>;
} {
  const data = new Map<string, string>(Object.entries(init));
  return {
    data,
    get: (key) => data.get(key) ?? null,
    set: (key, value) => void data.set(key, value),
    remove: (key) => void data.delete(key),
  };
}
