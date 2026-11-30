import type { Db } from "../db/client.js";
import type { Metrics } from "../metrics.js";
import { createHomeService } from "./home.js";
import { createLikesService } from "./likes.js";
import { createRadioService } from "./radio.js";
import type { Random } from "./rng.js";
import type { MusicService } from "./service.js";

/** Phase 8 services that share one wiring: likes, the home rows (cache) and radio. */
export function createPersonalMusic(deps: {
  db: Db;
  music: MusicService;
  now: () => number;
  rng: Random;
  likesMax: number;
  metrics: Pick<Metrics, "likeWrites" | "radioRequests" | "radioSeconds" | "radioCandidates">;
}) {
  const { db, music, now, metrics } = deps;
  const home = createHomeService({ db, music, now });
  const likes = createLikesService({
    db,
    music,
    now,
    max: deps.likesMax,
    onWrite: (userId, op) => {
      metrics.likeWrites.inc({ op });
      home.invalidate(userId);
    },
  });
  const radio = createRadioService({
    db,
    music,
    now,
    rng: deps.rng,
    onRequest: (seed) => metrics.radioRequests.inc({ seed }),
    onDone: ({ seconds, candidates }) => {
      metrics.radioSeconds.observe(seconds);
      metrics.radioCandidates.observe(candidates);
    },
  });
  return { home, likes, radio };
}
