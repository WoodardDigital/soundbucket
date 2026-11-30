/**
 * Which kind of thing the one audio element is serving. Shared by the book engine and the music
 * engine (neither imports the other for this) and by the UI.
 */
export const playerMode = $state<{
  current: "book" | "music";
  /** Registered by the music engine: stops music and clears its context (mixed listening rule 2). */
  releaseMusic: (() => void) | null;
}>({ current: "book", releaseMusic: null });
