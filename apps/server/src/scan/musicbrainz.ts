/**
 * Optional MusicBrainz and Cover Art Archive enrichment (`PHASE3-SPEC.md` 3a.7). A background pass,
 * never part of a scan. Fills empty fields only; never renames, never writes to the bucket.
 */
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.js";
import { immediate } from "../db/client.js";
import type { Logger } from "../lib/logger.js";
import {
  type ConsecutiveFailures,
  type MinIntervalLimiter,
  retryAfterMs,
} from "../lib/ratelimit-min-interval.js";
import { redactUrls } from "../lib/redact.js";
import type { Metrics } from "../metrics.js";
import { ALBUM_VISIBLE } from "../music/visibility.js";
import { buildCover, type CoverSettings } from "./covers.js";
import { pickMbGenres } from "./music-genres.js";
import { normName } from "./music-names.js";
import { MBID } from "./music-tags.js";
import { setTrackGenres } from "./strategy-music.js";

export type Host = "musicbrainz" | "coverart";

// --- pure helpers ---------------------------------------------------------------------------------

/** Escape Lucene special characters so a title or name is data, never query syntax. */
export function luceneEscape(s: string): string {
  return s.replace(/[+\-!(){}[\]^"~*?:\\/&|]/g, (c) => `\\${c}`);
}

export function releaseQuery(title: string, artist: string | null): string {
  const t = `release:"${luceneEscape(title)}"`;
  return artist ? `${t} AND artist:"${luceneEscape(artist)}"` : t;
}

export interface MbArtistCredit {
  name?: string;
  joinphrase?: string;
  artist?: { id?: string; name?: string };
}
export interface MbRelease {
  id: string;
  score?: number;
  title?: string;
  date?: string;
  "artist-credit"?: MbArtistCredit[];
  "track-count"?: number;
  media?: { "track-count"?: number }[];
  "release-group"?: { id?: string; "primary-type"?: string | null };
}

export const releaseTrackCount = (r: MbRelease): number | null =>
  typeof r["track-count"] === "number"
    ? r["track-count"]
    : r.media?.length
      ? r.media.reduce((n, m) => n + (m["track-count"] ?? 0), 0)
      : null;

/** The credit as one string (`A feat. B` keeps its join phrases). */
export const creditName = (credit: MbArtistCredit[] | undefined): string =>
  (credit ?? [])
    .map((c) => (c.name ?? c.artist?.name ?? "") + (c.joinphrase ?? ""))
    .join("")
    .trim();

export interface AlbumFacts {
  title: string;
  artist: string;
  compilation: boolean;
  trackCount: number;
}

export type Acceptance =
  | { status: "match"; release: MbRelease }
  | { status: "ambiguous" }
  | { status: "none" };

/**
 * Conservative acceptance of search results (score, title, artist, track count, ambiguity).
 *
 * Track count: a release with fewer tracks than the album has (by more than 2) is never it. Releases
 * within 2 tracks are preferred. Most real libraries also hold partial albums (one or two tracks of
 * a bigger record), so when no release is that close, a longer release still matches, as long as
 * the candidates agree on one release group (or exactly one of them is an Album).
 */
export function acceptCandidates(album: AlbumFacts, results: MbRelease[]): Acceptance {
  const ok = results.filter((r) => {
    if ((r.score ?? 0) < 95) return false;
    if (normName(r.title ?? "") !== normName(album.title)) return false;
    const names = new Set([
      normName(creditName(r["artist-credit"])),
      ...(r["artist-credit"] ?? []).map((c) => normName(c.name ?? c.artist?.name ?? "")),
    ]);
    if (!album.compilation && !names.has(normName(album.artist))) return false;
    const n = releaseTrackCount(r);
    if (n !== null && n < album.trackCount - 2) return false;
    return true;
  });
  const groupOf = (r: MbRelease) => r["release-group"]?.id ?? r.id;
  const pick = (cands: MbRelease[]): Acceptance => {
    if (cands.length === 0) return { status: "none" };
    if (new Set(cands.map(groupOf)).size > 1) return { status: "ambiguous" };
    return { status: "match", release: cands[0] as MbRelease };
  };
  const close = ok.filter((r) => {
    const n = releaseTrackCount(r);
    return n === null || Math.abs(n - album.trackCount) <= 2;
  });
  if (close.length > 0) return pick(close);
  // Only longer releases: the album here is a partial copy.
  const whole = pick(ok);
  if (whole.status !== "ambiguous") return whole;
  const albums = ok.filter((r) => r["release-group"]?.["primary-type"]?.toLowerCase() === "album");
  return albums.length > 0 ? pick(albums) : whole;
}

export type AlbumTypeName = "album" | "single" | "ep" | "other";
export function mapPrimaryType(t: string | null | undefined): AlbumTypeName | null {
  if (!t) return null;
  const l = t.toLowerCase();
  if (l === "album" || l === "single" || l === "ep") return l;
  return "other";
}

export interface CurrentAlbum {
  year: number | null;
  type: string | null;
  mbidRelease: string | null;
  mbidReleaseGroup: string | null;
  artistName: string;
  artistMbid: string | null;
}
export interface Matched {
  releaseId: string | null;
  releaseGroupId: string | null;
  primaryType: string | null;
  year: number | null;
  credit: MbArtistCredit[] | null;
}
export interface Fill {
  year?: number;
  type?: AlbumTypeName;
  mbidRelease?: string;
  mbidReleaseGroup?: string;
  artistMbid?: string;
}

/** Each field is filled independently and only when the target is empty. */
export function planFill(cur: CurrentAlbum, m: Matched): Fill {
  const fill: Fill = {};
  if (cur.year === null && m.year !== null) fill.year = m.year;
  const type = mapPrimaryType(m.primaryType);
  if (cur.type === null && type) fill.type = type;
  if (cur.mbidRelease === null && m.releaseId && MBID.test(m.releaseId))
    fill.mbidRelease = m.releaseId;
  if (cur.mbidReleaseGroup === null && m.releaseGroupId && MBID.test(m.releaseGroupId))
    fill.mbidReleaseGroup = m.releaseGroupId;
  const credit = m.credit ?? [];
  const only = credit.length === 1 ? credit[0] : undefined;
  const id = only?.artist?.id;
  if (
    cur.artistMbid === null &&
    id &&
    MBID.test(id) &&
    normName(only?.artist?.name ?? only?.name ?? "") === normName(cur.artistName)
  )
    fill.artistMbid = id;
  return fill;
}

const yearOf = (d: string | undefined | null): number | null => {
  const m = d ? /^(\d{4})/.exec(d) : null;
  return m ? Number(m[1]) : null;
};
const LOOPBACK = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

// --- HTTP -----------------------------------------------------------------------------------------

/** Retries of one request after a 429/503 before the pass stops, and the minimum wait before each. */
const THROTTLE_RETRIES = 3;
const THROTTLE_BACKOFF_MS = [3_000, 8_000, 20_000];

export class ThrottledError extends Error {
  constructor(readonly retryMs: number) {
    super("throttled by the remote service");
    this.name = "ThrottledError";
  }
}
export class RequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RequestError";
  }
}

export interface HttpDeps {
  userAgent: string;
  limiter: MinIntervalLimiter;
  metrics: Pick<Metrics, "musicbrainzRequests">;
  failures: ConsecutiveFailures;
  now: () => number;
  /** Replaceable in tests (spy on the fetch layer). */
  fetch?: typeof fetch;
}

const TIMEOUT_MS = 10_000;
const MAX_JSON = 2 * 1024 * 1024;
const MAX_IMAGE = 10 * 1024 * 1024;

export class MbHttp {
  constructor(private readonly d: HttpDeps) {}

  private checkUrl(u: URL): void {
    if (u.protocol !== "https:" && !(u.protocol === "http:" && LOOPBACK.has(u.hostname)))
      throw new RequestError("refusing a non-https URL");
  }

  /** A redirect may only stay on the configured host (and, for CAA, go to archive.org storage). */
  private checkRedirect(host: Host, first: URL, next: URL): void {
    this.checkUrl(next);
    const h = next.hostname.toLowerCase();
    const sameHost = h === first.hostname.toLowerCase() && next.port === first.port;
    const archive = host === "coverart" && (h === "archive.org" || h.endsWith(".archive.org"));
    // Hosts other than the configured one must be archive.org names, which also rules out literal
    // loopback and private addresses (unless the configured base is itself that host).
    if (!sameHost && !archive) throw new RequestError("refusing a redirect to another host");
  }

  private async readBody(res: Response, max: number): Promise<Buffer> {
    const reader = res.body?.getReader();
    if (!reader) return Buffer.alloc(0);
    const parts: Buffer[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > max) {
        await reader.cancel().catch(() => undefined);
        throw new RequestError("response too large");
      }
      parts.push(Buffer.from(value));
    }
    return Buffer.concat(parts);
  }

  /** One rate-limited request (plus at most one redirect). `null` body means 404. */
  private async request(
    host: Host,
    url: string,
    accept: string,
    max: number,
  ): Promise<Buffer | null> {
    const f = this.d.fetch ?? fetch;
    const outcome = (o: "ok" | "not_found" | "throttled" | "error") =>
      this.d.metrics.musicbrainzRequests.inc({ host, outcome: o });
    try {
      const first = new URL(url);
      let target = first;
      this.checkUrl(target);
      let res: Response | undefined;
      for (let attempt = 0; ; attempt++) {
        target = first;
        for (let hop = 0; hop < 2; hop++) {
          await this.d.limiter.acquire(); // every hop takes a slot
          res = await f(target, {
            method: "GET",
            redirect: "manual",
            credentials: "omit",
            headers: { "user-agent": this.d.userAgent, accept },
            signal: AbortSignal.timeout(TIMEOUT_MS),
          });
          if (res.status >= 300 && res.status < 400 && hop === 0) {
            const loc = res.headers.get("location");
            await res.body?.cancel().catch(() => undefined);
            if (!loc) throw new RequestError("redirect without a location");
            target = new URL(loc, target);
            this.checkRedirect(host, first, target);
            continue;
          }
          break;
        }
        if (!res) throw new RequestError("no response");
        if (res.status === 404) {
          await res.body?.cancel().catch(() => undefined);
          outcome("not_found");
          this.d.failures.success();
          return null;
        }
        if (res.status === 429 || res.status === 503) {
          // MusicBrainz sheds load with 503 "server busy" (often Retry-After: 0) even when this
          // client is well inside its own rate. Back off and retry a few times before giving up
          // on the pass, so one busy moment does not cost ten minutes.
          const ms = Math.max(
            retryAfterMs(res.headers.get("retry-after"), this.d.now()),
            THROTTLE_BACKOFF_MS[attempt] ?? 20_000,
          );
          await res.body?.cancel().catch(() => undefined);
          this.d.limiter.penalize(ms);
          outcome("throttled");
          if (attempt < THROTTLE_RETRIES) continue;
          throw new ThrottledError(ms);
        }
        break;
      }
      if (!res) throw new RequestError("no response");
      if (!res.ok) {
        await res.body?.cancel().catch(() => undefined);
        throw new RequestError(`HTTP ${res.status}`);
      }
      const body = await this.readBody(res, max);
      outcome("ok");
      this.d.failures.success();
      return body;
    } catch (err) {
      if (err instanceof ThrottledError) throw err;
      outcome("error");
      this.d.failures.failure();
      // Never echo the URL (it carries album titles): host and reason only.
      throw new RequestError(
        `${host} request failed: ${redactUrls(err instanceof Error ? err.message : String(err))}`.slice(
          0,
          200,
        ),
      );
    }
  }

  async json<T>(host: Host, url: string): Promise<T | null> {
    const body = await this.request(host, url, "application/json", MAX_JSON);
    if (!body) return null;
    try {
      return JSON.parse(body.toString("utf8")) as T;
    } catch {
      this.d.failures.failure();
      throw new RequestError(`${host} sent unparsable JSON`);
    }
  }

  image(host: Host, url: string): Promise<Buffer | null> {
    return this.request(host, url, "image/*", MAX_IMAGE);
  }
}

// --- the pass --------------------------------------------------------------------------------------

export interface EnricherDeps {
  db: Db;
  http: MbHttp;
  failures: ConsecutiveFailures;
  urls: { musicbrainz: string; coverart: string };
  batch: number;
  covers: CoverSettings;
  logger: Logger;
  metrics: Pick<Metrics, "musicbrainzAlbums" | "musicbrainzGenres">;
  now: () => number;
  /** Not before the end of a running scan. */
  scanBusy?: () => boolean;
}

export interface PassResult {
  processed: number;
  matched: number;
  nomatch: number;
  error: number;
  stopped: "throttled" | "breaker" | "scan" | null;
}

interface Row {
  item_id: string;
  library_id: string;
  title: string;
  cover_art_id: string | null;
  item_updated_at: number;
  mb_attempted_at: number | null;
  mb_status: string;
  year: number | null;
  type: string | null;
  compilation: number;
  mbid_release: string | null;
  mbid_release_group: string | null;
  artist_id: string;
  artist_name: string;
  artist_mbid: string | null;
  track_count: number;
}

const RETRY_ERROR_MS = 7 * 86_400_000;
const RETRY_NOMATCH_MS = 30 * 86_400_000;

export class MusicBrainzEnricher {
  private running = false;
  constructor(private readonly d: EnricherDeps) {}

  get busy(): boolean {
    return this.running;
  }

  private work(): Row[] {
    const t = this.d.now();
    return this.d.db.all<Row>(
      sql`SELECT items.id AS item_id, items.library_id, items.title, items.cover_art_id, items.updated_at AS item_updated_at, al.mb_attempted_at, al.mb_status, al.year, al.type, al.compilation, al.mbid_release, al.mbid_release_group, ar.id AS artist_id, ar.name AS artist_name, ar.mbid AS artist_mbid,
        (SELECT count(*) FROM tracks t JOIN files tf ON tf.id = t.file_id WHERE t.album_item_id = items.id AND tf.missing_since IS NULL AND tf.probe_status = 'ok') AS track_count
        FROM albums al JOIN items ON items.id = al.item_id JOIN artists ar ON ar.id = al.album_artist_id
        WHERE ${ALBUM_VISIBLE} AND (al.mb_status = 'pending'
          OR (al.mb_status = 'matched' AND al.mb_genres IS NULL)
          OR (al.mb_status = 'error' AND coalesce(al.mb_attempted_at, 0) < ${t - RETRY_ERROR_MS})
          OR (al.mb_status = 'nomatch' AND coalesce(al.mb_attempted_at, 0) < ${t - RETRY_NOMATCH_MS}))
        ORDER BY CASE al.mb_status WHEN 'pending' THEN 0 WHEN 'matched' THEN 1 ELSE 2 END, items.added_at, items.id LIMIT ${this.d.batch}`,
    );
  }

  async runPass(): Promise<PassResult> {
    const res: PassResult = { processed: 0, matched: 0, nomatch: 0, error: 0, stopped: null };
    if (this.running) return res;
    if (this.d.scanBusy?.()) return { ...res, stopped: "scan" };
    this.running = true;
    try {
      for (const row of this.work()) {
        if (this.d.scanBusy?.()) {
          res.stopped = "scan";
          break;
        }
        try {
          if (row.mb_status === "matched") {
            // Matched before genres existed (or a genre fetch failed): only the genres are fetched.
            await this.catchUpGenres(row);
            res.processed++;
            if (this.d.failures.tripped) {
              this.d.logger.warn("musicbrainz: three failures in a row; pass stopped");
              res.stopped = "breaker";
              break;
            }
            continue;
          }
          const outcome = await this.processAlbum(row);
          this.finish(row, outcome);
          res[outcome]++;
          res.processed++;
          this.d.metrics.musicbrainzAlbums.inc({ result: outcome });
        } catch (err) {
          if (err instanceof ThrottledError) {
            this.d.logger.warn(
              { retryAfterMs: err.retryMs },
              "musicbrainz throttled; pass stopped",
            );
            res.stopped = "throttled";
            break; // the album stays pending
          }
          this.finish(row, "error");
          res.error++;
          res.processed++;
          this.d.metrics.musicbrainzAlbums.inc({ result: "error" });
          this.d.logger.warn(
            { err: redactUrls(err instanceof Error ? err.message : String(err)) },
            "musicbrainz enrichment failed for an album",
          );
        }
        if (this.d.failures.tripped) {
          this.d.logger.warn("musicbrainz: three failures in a row; pass stopped");
          res.stopped = "breaker";
          break;
        }
      }
      return res;
    } finally {
      this.running = false;
    }
  }

  /** Only when the album was not rewritten (by a scan) since this pass read it. */
  private finish(row: Row, status: "matched" | "nomatch" | "error"): void {
    this.d.db.run(
      sql`UPDATE albums SET mb_status = ${status}, mb_attempted_at = ${this.d.now()}
        WHERE item_id = ${row.item_id} AND coalesce(mb_attempted_at, 0) = ${row.mb_attempted_at ?? 0}
        AND (SELECT updated_at FROM items WHERE id = ${row.item_id}) = ${row.item_updated_at}`,
    );
  }

  /**
   * Genres of a release group, else of the first credited artist: `genres` is the release group's
   * list when the match call already carried it. `null` means a fetch failed (retried later).
   */
  private async fetchGenres(
    rg: string | null,
    artistMbid: string | null,
    genres?: unknown[],
  ): Promise<string[] | null> {
    const { http, urls, metrics } = this.d;
    try {
      let list = genres;
      if (list === undefined && rg) {
        const g = await http.json<{ genres?: unknown[] }>(
          "musicbrainz",
          `${urls.musicbrainz}/release-group/${rg}?inc=genres&fmt=json`,
        );
        list = g?.genres;
      }
      const fromGroup = pickMbGenres(list);
      if (fromGroup.length > 0) {
        metrics.musicbrainzGenres.inc({ source: "release_group" });
        return fromGroup;
      }
      if (artistMbid) {
        const ar = await http.json<{ genres?: unknown[] }>(
          "musicbrainz",
          `${urls.musicbrainz}/artist/${artistMbid}?inc=genres&fmt=json`,
        );
        const fromArtist = pickMbGenres(ar?.genres);
        if (fromArtist.length > 0) {
          metrics.musicbrainzGenres.inc({ source: "artist" });
          return fromArtist;
        }
      }
      metrics.musicbrainzGenres.inc({ source: "none" });
      return [];
    } catch (err) {
      if (err instanceof ThrottledError) throw err;
      metrics.musicbrainzGenres.inc({ source: "error" });
      this.d.logger.warn(
        { err: redactUrls(err instanceof Error ? err.message : String(err)) },
        "musicbrainz genre fetch failed for an album",
      );
      return null;
    }
  }

  /**
   * Store the album's genres and give them to its untagged tracks, unless a scan rewrote the album
   * since this pass read it. Returns whether anything was written.
   */
  private writeGenres(tx: Tx, a: Row, genres: string[]): boolean {
    const r = tx.run(
      sql`UPDATE albums SET mb_genres = ${JSON.stringify(genres)} WHERE item_id = ${a.item_id}
        AND (SELECT updated_at FROM items WHERE id = ${a.item_id}) = ${a.item_updated_at}`,
    );
    if (r.changes === 0) return false;
    const ids = tx.all<{ id: string }>(
      sql`SELECT id FROM tracks WHERE album_item_id = ${a.item_id} AND has_tag_genres = 0`,
    );
    const cache = new Map<string, string>();
    for (const t of ids) setTrackGenres(tx, a.library_id, t.id, genres, cache);
    tx.run(
      sql`DELETE FROM genres WHERE library_id = ${a.library_id} AND NOT EXISTS (SELECT 1 FROM track_genres tg WHERE tg.genre_id = genres.id)`,
    );
    return true;
  }

  private async catchUpGenres(a: Row): Promise<void> {
    const rg =
      a.mbid_release_group && MBID.test(a.mbid_release_group) ? a.mbid_release_group : null;
    const artist = a.artist_mbid && MBID.test(a.artist_mbid) ? a.artist_mbid : null;
    let genres: string[] | null = [];
    if (rg) genres = await this.fetchGenres(rg, artist);
    else this.d.metrics.musicbrainzGenres.inc({ source: "none" });
    if (genres) {
      const found = genres;
      immediate(this.d.db, (tx) => this.writeGenres(tx, a, found));
    }
  }

  private async processAlbum(a: Row): Promise<"matched" | "nomatch"> {
    const { http, urls } = this.d;
    let m: Matched | null = null;
    let rgGenres: unknown[] | undefined;
    const rel = a.mbid_release && MBID.test(a.mbid_release) ? a.mbid_release : null;
    const rg =
      a.mbid_release_group && MBID.test(a.mbid_release_group) ? a.mbid_release_group : null;
    if (rel) {
      const r = await http.json<MbRelease>(
        "musicbrainz",
        `${urls.musicbrainz}/release/${rel}?inc=release-groups+artist-credits&fmt=json`,
      );
      if (r)
        m = {
          releaseId: rel,
          releaseGroupId: r["release-group"]?.id ?? null,
          primaryType: r["release-group"]?.["primary-type"] ?? null,
          year: yearOf(r.date),
          credit: r["artist-credit"] ?? null,
        };
    } else if (rg) {
      const g = await http.json<{
        id?: string;
        "primary-type"?: string | null;
        "first-release-date"?: string;
        "artist-credit"?: MbArtistCredit[];
        genres?: unknown[];
      }>(
        "musicbrainz",
        `${urls.musicbrainz}/release-group/${rg}?inc=artist-credits+genres&fmt=json`,
      );
      if (g) {
        rgGenres = Array.isArray(g.genres) ? g.genres : [];
        m = {
          releaseId: null,
          releaseGroupId: rg,
          primaryType: g["primary-type"] ?? null,
          year: yearOf(g["first-release-date"]),
          credit: g["artist-credit"] ?? null,
        };
      }
    } else {
      const unknownArtist = ["various artists", "unknown artist"].includes(normName(a.artist_name));
      const q = releaseQuery(a.title, unknownArtist ? null : a.artist_name);
      const found = await http.json<{ releases?: MbRelease[] }>(
        "musicbrainz",
        `${urls.musicbrainz}/release?query=${encodeURIComponent(q)}&limit=5&fmt=json`,
      );
      const acc = acceptCandidates(
        {
          title: a.title,
          artist: a.artist_name,
          compilation: a.compilation === 1,
          trackCount: a.track_count,
        },
        found?.releases ?? [],
      );
      if (acc.status === "match") {
        const r = acc.release;
        m = {
          releaseId: r.id,
          releaseGroupId: r["release-group"]?.id ?? null,
          primaryType: r["release-group"]?.["primary-type"] ?? null,
          year: yearOf(r.date),
          credit: r["artist-credit"] ?? null,
        };
      }
    }
    if (!m) return "nomatch";

    const fill = planFill(
      {
        year: a.year,
        type: a.type,
        mbidRelease: a.mbid_release,
        mbidReleaseGroup: a.mbid_release_group,
        artistName: a.artist_name,
        artistMbid: a.artist_mbid,
      },
      m,
    );

    // Cover, only when the album has none.
    let cover: Awaited<ReturnType<typeof buildCover>> = null;
    if (!a.cover_art_id) {
      const valid = (v: string | null | undefined): string | null => (v && MBID.test(v) ? v : null);
      const relId = rel ?? valid(m.releaseId);
      const rgId = rg ?? valid(m.releaseGroupId);
      const url = relId
        ? `${urls.coverart}/release/${relId}/front-500`
        : rgId
          ? `${urls.coverart}/release-group/${rgId}/front-500`
          : null;
      if (url) {
        const bytes = await http.image("coverart", url);
        if (bytes)
          cover = await buildCover(this.d.covers, {
            kind: "bytes",
            bytes,
            extension: ".jpg",
            source: "caa",
          });
      }
    }

    // Genres: a failed fetch keeps the match and leaves `mb_genres` NULL for the catch-up pass.
    const firstCredit = m.credit?.[0]?.artist?.id;
    const genreRg =
      rg ?? (m.releaseGroupId && MBID.test(m.releaseGroupId) ? m.releaseGroupId : null);
    const genreArtist =
      firstCredit && MBID.test(firstCredit)
        ? firstCredit
        : a.artist_mbid && MBID.test(a.artist_mbid)
          ? a.artist_mbid
          : null;
    const mbGenres = await this.fetchGenres(genreRg, genreArtist, rgGenres);

    const filled = Object.keys(fill).length > 0 || cover !== null;
    const t = this.d.now();
    immediate(this.d.db, (tx) => {
      if (fill.year !== undefined)
        tx.run(
          sql`UPDATE albums SET year = ${fill.year} WHERE item_id = ${a.item_id} AND year IS NULL`,
        );
      if (fill.type !== undefined)
        tx.run(
          sql`UPDATE albums SET type = ${fill.type} WHERE item_id = ${a.item_id} AND type IS NULL`,
        );
      if (fill.mbidRelease !== undefined)
        tx.run(
          sql`UPDATE albums SET mbid_release = ${fill.mbidRelease} WHERE item_id = ${a.item_id} AND mbid_release IS NULL`,
        );
      if (fill.mbidReleaseGroup !== undefined)
        tx.run(
          sql`UPDATE albums SET mbid_release_group = ${fill.mbidReleaseGroup} WHERE item_id = ${a.item_id} AND mbid_release_group IS NULL`,
        );
      if (fill.artistMbid !== undefined)
        tx.run(
          sql`UPDATE artists SET mbid = ${fill.artistMbid} WHERE id = ${a.artist_id} AND mbid IS NULL`,
        );
      if (cover) {
        tx.run(
          sql`INSERT OR IGNORE INTO art (id, hash, source, width, height, created_at) VALUES (${randomUUID()}, ${cover.hash}, 'caa', ${cover.width}, ${cover.height}, ${t})`,
        );
        tx.run(
          sql`UPDATE items SET cover_art_id = (SELECT id FROM art WHERE hash = ${cover.hash}) WHERE id = ${a.item_id} AND cover_art_id IS NULL`,
        );
      }
      if (mbGenres) this.writeGenres(tx, a, mbGenres);
      if (filled)
        tx.run(sql`UPDATE albums SET metadata_source = 'musicbrainz' WHERE item_id = ${a.item_id}`);
    });
    return "matched";
  }
}
