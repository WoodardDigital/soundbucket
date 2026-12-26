import type { SmartRule, SmartRules } from "@soundbucket/api";
import { type SQL, sql } from "drizzle-orm";
import { normName } from "../scan/music-names.js";
import { MusicError, mulberry32, scrambleKey } from "./rng.js";
import type { MusicScope } from "./service.js";

/**
 * Smart-playlist rule compiler (HARD RULE 2). Pure: rules in, `{sql, params}` out.
 *
 * The SQL text is assembled only from string literals in this file, chosen by closed `switch`
 * statements over the field, operator and sort names. A rule's value is never part of the text: it
 * is always a positional `?` parameter. Unknown fields or operators throw (the zod schema has
 * already refused them at the API edge; this is the second line).
 */
export interface CompiledSmart {
  /** `SELECT t.id ... ORDER BY ... LIMIT ?`, only `?` placeholders for values. */
  sql: string;
  params: unknown[];
  /** `SELECT count(*) ...` over the same match (no sort, no limit). */
  countSql: string;
  countParams: unknown[];
  /**
   * `SELECT count(*) AS n, sum(duration) AS d` over exactly the rows `sql` returns (same order and
   * limit), for list summaries that need no track details. Takes `params`.
   */
  summarySql: string;
}

const DAY_MS = 86_400_000;

const BASE = `FROM tracks t JOIN files tf ON tf.id = t.file_id JOIN items i ON i.id = t.album_item_id JOIN albums al ON al.item_id = i.id JOIN artists ar ON ar.id = al.album_artist_id`;
const PLAYS_JOIN = `LEFT JOIN (SELECT target_id AS pid, count(*) AS plays, max(started_at) AS last_played FROM play_history WHERE user_id = ? AND target_type = 'track' GROUP BY target_id) pc ON pc.pid = t.id`;
const VISIBLE = `(tf.missing_since IS NULL AND tf.probe_status = 'ok')`;
const ALBUM_TYPE = `coalesce(al.type, CASE WHEN al.compilation THEN 'compilation' ELSE 'album' END)`;

interface Frag {
  text: string;
  params: unknown[];
}
const frag = (text: string, ...params: unknown[]): Frag => ({ text, params });

/** Escape `%`, `_` and `\` so a value is matched literally by `LIKE ... ESCAPE '\'`. */
export const escapeLike = (v: string): string => v.replace(/[\\%_]/g, "\\$&");

const bad = (what: string): never => {
  throw new MusicError(400, "invalid_rules", `invalid rule: ${what}`);
};

function textRule(field: string, op: string, value: string): Frag {
  // `col` is a fixed fragment per field; `negate` wraps multi-valued fields in NOT EXISTS.
  let sqlCol: string;
  let multi: ((cmp: string) => string) | null = null;
  let isGenre = false;
  switch (field) {
    case "title":
      sqlCol = "t.title";
      break;
    case "album":
      sqlCol = "i.title";
      break;
    case "albumArtist":
      sqlCol = "ar.name";
      break;
    case "artist":
      sqlCol = "a3.name";
      multi = (cmp) =>
        `EXISTS (SELECT 1 FROM track_artists ta3 JOIN artists a3 ON a3.id = ta3.artist_id WHERE ta3.track_id = t.id AND ${cmp})`;
      break;
    case "genre":
      sqlCol = "g3.norm_name";
      isGenre = true;
      multi = (cmp) =>
        `EXISTS (SELECT 1 FROM track_genres tg3 JOIN genres g3 ON g3.id = tg3.genre_id WHERE tg3.track_id = t.id AND ${cmp})`;
      break;
    default:
      return bad(`field ${field}`);
  }
  const v = isGenre ? normName(value) : value;
  let cmp: string;
  let param: string;
  let negate = false;
  switch (op) {
    case "is":
      cmp = `${sqlCol} = ? COLLATE NOCASE`;
      param = v;
      break;
    case "isNot":
      cmp = `${sqlCol} = ? COLLATE NOCASE`;
      param = v;
      negate = true;
      break;
    case "contains":
      cmp = `${sqlCol} LIKE ? ESCAPE '\\'`;
      param = `%${escapeLike(v)}%`;
      break;
    case "notContains":
      cmp = `${sqlCol} LIKE ? ESCAPE '\\'`;
      param = `%${escapeLike(v)}%`;
      negate = true;
      break;
    default:
      return bad(`operator ${op}`);
  }
  if (multi) {
    const e = multi(cmp);
    return frag(negate ? `NOT ${e}` : e, param);
  }
  return frag(negate ? `NOT (${cmp})` : `(${cmp})`, param);
}

function numberRule(field: string, op: string, value: number | [number, number]): Frag {
  let col: string;
  switch (field) {
    case "year":
      col = "al.year";
      break;
    case "plays":
      col = "coalesce(pc.plays, 0)";
      break;
    case "durationSec":
      col = "(t.duration_ms / 1000.0)";
      break;
    default:
      return bad(`field ${field}`);
  }
  if (op === "between") {
    if (!Array.isArray(value)) return bad("between needs two numbers");
    const lo = Math.min(value[0], value[1]);
    const hi = Math.max(value[0], value[1]);
    return frag(`(${col} BETWEEN ? AND ?)`, lo, hi);
  }
  if (typeof value !== "number" || !Number.isFinite(value)) return bad("number expected");
  switch (op) {
    case "eq":
      return frag(`(${col} = ?)`, value);
    case "lt":
      return frag(`(${col} < ?)`, value);
    case "gt":
      return frag(`(${col} > ?)`, value);
    default:
      return bad(`operator ${op}`);
  }
}

function dateRule(field: string, op: string, days: number, now: number): Frag {
  if (!Number.isInteger(days) || days < 1 || days > 3650) return bad("days out of range");
  const cutoff = now - days * DAY_MS;
  if (field === "added") {
    if (op === "inLastDays") return frag("(t.added_at > ?)", cutoff);
    if (op === "notInLastDays") return frag("(t.added_at <= ?)", cutoff);
    return bad(`operator ${op}`);
  }
  if (field === "lastPlayed") {
    if (op === "inLastDays") return frag("(pc.last_played > ?)", cutoff);
    if (op === "notInLastDays")
      return frag("(pc.last_played IS NULL OR pc.last_played <= ?)", cutoff);
    return bad(`operator ${op}`);
  }
  return bad(`field ${field}`);
}

function ruleFrag(rule: SmartRule, scope: MusicScope, userId: string, now: number): Frag {
  const r = rule as { field: string; op: string; value?: unknown };
  switch (r.field) {
    case "genre":
    case "artist":
    case "albumArtist":
    case "album":
    case "title":
      if (typeof r.value !== "string") return bad("text expected");
      return textRule(r.field, r.op, r.value);
    case "year":
    case "plays":
    case "durationSec":
      return numberRule(r.field, r.op, r.value as number | [number, number]);
    case "added":
    case "lastPlayed":
      if (r.op === "never") {
        if (r.field !== "lastPlayed") return bad("never is for lastPlayed");
        return frag("(pc.last_played IS NULL)");
      }
      return dateRule(r.field, r.op, r.value as number, now);
    case "liked": {
      if (r.op !== "is" || typeof r.value !== "boolean") return bad("liked expects a boolean");
      const e = `EXISTS (SELECT 1 FROM track_likes tl WHERE tl.user_id = ? AND tl.track_id = t.id)`;
      return frag(r.value ? e : `NOT ${e}`, userId);
    }
    case "library": {
      if (typeof r.value !== "string") return bad("library id expected");
      // A library the member cannot reach matches nothing (`is`) or everything in scope (`isNot`).
      const inScope = scope.libraryIds.includes(r.value);
      if (r.op === "is") return inScope ? frag("(t.library_id = ?)", r.value) : frag("(0 = 1)");
      if (r.op === "isNot") return inScope ? frag("(t.library_id <> ?)", r.value) : frag("(1 = 1)");
      return bad(`operator ${r.op}`);
    }
    case "albumType": {
      if (typeof r.value !== "string") return bad("album type expected");
      if (r.op === "is") return frag(`(${ALBUM_TYPE} = ?)`, r.value);
      if (r.op === "isNot") return frag(`(${ALBUM_TYPE} <> ?)`, r.value);
      return bad(`operator ${r.op}`);
    }
    default:
      return bad(`field ${r.field}`);
  }
}

function orderFrag(sort: SmartRules["sort"], userId: string, seed: number): Frag {
  const d = sort.order === "desc" ? "DESC" : sort.order === "asc" ? "ASC" : bad("sort order");
  switch (sort.field) {
    case "added":
      return frag(`t.added_at ${d}, t.id`);
    case "title":
      return frag(`t.sort_title ${d}, t.id`);
    case "artist":
      // Stored first credited artist's sort name (kept by triggers on track_artists).
      return frag(`t.first_artist_sort ${d}, i.sort_title, t.disc, t.number, t.id`);
    case "album":
      return frag(`i.sort_title ${d}, t.disc, (t.number IS NULL), t.number, t.id`);
    case "year":
      return frag(`(al.year IS NULL), al.year ${d}, i.sort_title, t.id`);
    case "plays":
      return frag(`coalesce(pc.plays, 0) ${d}, t.id`);
    case "lastPlayed":
      return frag(`(pc.last_played IS NULL), pc.last_played ${d}, t.id`);
    case "liked": {
      const x = `(SELECT tl.liked_at FROM track_likes tl WHERE tl.user_id = ? AND tl.track_id = t.id)`;
      return frag(`(${x} IS NULL), ${x} ${d}, t.id`, userId, userId);
    }
    case "random":
      return frag(`(t.rowid * ?) % 2147483647 ${d}, t.id`, scrambleKey(mulberry32(seed)));
    default:
      return bad(`sort ${String(sort.field)}`);
  }
}

/**
 * Reject a rule that names a library the member cannot reach (used when a playlist is created,
 * edited or previewed; evaluation itself stays lenient so a revoked grant never breaks a list).
 */
export function assertRulesInScope(rules: SmartRules, scope: MusicScope): void {
  for (const r of rules.rules)
    if (r.field === "library" && !scope.libraryIds.includes(r.value))
      throw new MusicError(400, "invalid_rules", "library is not available to you");
}

/** Compile `rules` for member `userId`. `seed` drives the `random` sort; `now` is the injected clock. */
export function compile(
  rules: SmartRules,
  scope: MusicScope,
  userId: string,
  now: number,
  seed = 0,
): CompiledSmart {
  const frags = rules.rules.map((r) => ruleFrag(r, scope, userId, now));
  const glue = rules.match === "any" ? " OR " : rules.match === "all" ? " AND " : bad("match");
  const order = orderFrag(rules.sort, userId, seed);
  const text = (f: Frag) => f.text;
  const needsPlays =
    rules.rules.some((r) => r.field === "plays" || r.field === "lastPlayed") ||
    rules.sort.field === "plays" ||
    rules.sort.field === "lastPlayed";
  const scopeText =
    scope.libraryIds.length === 0
      ? "0 = 1"
      : `t.library_id IN (${scope.libraryIds.map(() => "?").join(", ")})`;
  const join = needsPlays ? PLAYS_JOIN : "";
  const joinParams: unknown[] = needsPlays ? [userId] : [];
  const where = `${scopeText} AND ${VISIBLE} AND (${frags.map(text).join(glue)})`;
  const whereParams = [...scope.libraryIds, ...frags.flatMap((f) => f.params)];
  const limit = Math.max(1, Math.min(500, Math.floor(rules.limit ?? 100)));
  return {
    sql: `SELECT t.id ${BASE} ${join} WHERE ${where} ORDER BY ${order.text} LIMIT ?`,
    params: [...joinParams, ...whereParams, ...order.params, limit],
    countSql: `SELECT count(*) AS n ${BASE} ${join} WHERE ${where}`,
    countParams: [...joinParams, ...whereParams],
    summarySql: `SELECT count(*) AS n, coalesce(sum(d), 0) AS d FROM (SELECT t.duration_ms AS d ${BASE} ${join} WHERE ${where} ORDER BY ${order.text} LIMIT ?)`,
  };
}

/** Turn compiled text plus positional parameters into a bound drizzle statement. */
export function bind(text: string, params: unknown[]): SQL {
  const parts = text.split("?");
  if (parts.length !== params.length + 1) throw new Error("smart rules: placeholder mismatch");
  const out: SQL[] = [];
  parts.forEach((p, i) => {
    out.push(sql.raw(p));
    if (i < params.length) out.push(sql`${params[i]}`);
  });
  return sql.join(out, sql``);
}
