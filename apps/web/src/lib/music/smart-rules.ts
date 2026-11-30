/**
 * Smart playlist editor logic, kept out of the components so it can be unit tested: the field and
 * operator tables, the draft (all inputs are strings or booleans, as typed), validation messages and
 * the conversion to and from the API's `SmartRules`.
 */
import type { SmartRule, SmartRules } from "@soundbucket/api";

export type RuleField =
  | "genre"
  | "artist"
  | "albumArtist"
  | "album"
  | "title"
  | "year"
  | "plays"
  | "durationSec"
  | "added"
  | "lastPlayed"
  | "liked"
  | "library"
  | "albumType";

/** How a field's value is entered. */
export type ValueKind = "text" | "number" | "days" | "none" | "bool" | "library" | "albumType";

export const FIELDS: { field: RuleField; label: string }[] = [
  { field: "genre", label: "Genre" },
  { field: "artist", label: "Artist" },
  { field: "albumArtist", label: "Album artist" },
  { field: "album", label: "Album" },
  { field: "title", label: "Title" },
  { field: "year", label: "Year" },
  { field: "plays", label: "Plays" },
  { field: "durationSec", label: "Length (seconds)" },
  { field: "added", label: "Added" },
  { field: "lastPlayed", label: "Last played" },
  { field: "liked", label: "Liked" },
  { field: "library", label: "Library" },
  { field: "albumType", label: "Album type" },
];

const TEXT_FIELDS: RuleField[] = ["genre", "artist", "albumArtist", "album", "title"];
const NUMBER_FIELDS: RuleField[] = ["year", "plays", "durationSec"];

export const isTextField = (f: RuleField) => TEXT_FIELDS.includes(f);
export const isNumberField = (f: RuleField) => NUMBER_FIELDS.includes(f);
/** Fields whose "is" and "is not" can suggest existing names from the library. */
export const isPickerField = (f: RuleField) =>
  f === "genre" || f === "artist" || f === "albumArtist" || f === "album";

export const OP_LABELS: Record<string, string> = {
  is: "is",
  isNot: "is not",
  contains: "contains",
  notContains: "does not contain",
  eq: "equals",
  lt: "is less than",
  gt: "is more than",
  between: "is between",
  inLastDays: "is in the last",
  notInLastDays: "is not in the last",
  never: "never",
};

/** The operators that are valid for a field, in the order they are offered. */
export function opsFor(field: RuleField): string[] {
  if (isTextField(field)) return ["contains", "notContains", "is", "isNot"];
  if (isNumberField(field)) return ["eq", "lt", "gt", "between"];
  if (field === "added") return ["inLastDays", "notInLastDays"];
  if (field === "lastPlayed") return ["inLastDays", "notInLastDays", "never"];
  if (field === "liked") return ["is"];
  return ["is", "isNot"]; // library, albumType
}

export function valueKind(field: RuleField, op: string): ValueKind {
  if (isTextField(field)) return "text";
  if (isNumberField(field)) return "number";
  if (field === "added" || field === "lastPlayed") return op === "never" ? "none" : "days";
  if (field === "liked") return "bool";
  return field === "library" ? "library" : "albumType";
}

export const ALBUM_TYPES = ["album", "ep", "single", "compilation"] as const;
export const DAY_PRESETS = [7, 30, 90, 365] as const;
export const DAYS_MAX = 3650;
export const LIMIT_MAX = 500;
export const LIMIT_DEFAULT = 100;
export const MAX_RULES = 20;

export const SORT_FIELDS: { field: SmartRules["sort"]["field"]; label: string }[] = [
  { field: "added", label: "Date added" },
  { field: "title", label: "Title" },
  { field: "artist", label: "Artist" },
  { field: "album", label: "Album" },
  { field: "year", label: "Year" },
  { field: "plays", label: "Plays" },
  { field: "lastPlayed", label: "Last played" },
  { field: "liked", label: "Date liked" },
  { field: "random", label: "Random" },
];

export interface RuleDraft {
  /** Stable key for the list, never sent. */
  id: number;
  field: RuleField;
  op: string;
  /** Text value, a library id or an album type. */
  text: string;
  /** The number, the lower bound of "between", or the days. */
  a: string;
  /** The upper bound of "between". */
  b: string;
  flag: boolean;
}

export interface EditorDraft {
  name: string;
  match: "all" | "any";
  rules: RuleDraft[];
  sortField: SmartRules["sort"]["field"];
  sortOrder: "asc" | "desc";
  limit: string;
}

let nextId = 1;

export function newRule(field: RuleField = "genre", over: Partial<RuleDraft> = {}): RuleDraft {
  const op = opsFor(field)[0] as string;
  return {
    id: nextId++,
    field,
    op,
    text: field === "albumType" ? "album" : "",
    a: "",
    b: "",
    flag: true,
    ...over,
  };
}

/** The same rule row (same `id`) switched to another field, with its operator and values reset. */
export function withField(rule: RuleDraft, field: RuleField): RuleDraft {
  return { ...newRule(field), id: rule.id };
}

export function newDraft(): EditorDraft {
  return {
    name: "",
    match: "all",
    rules: [newRule("genre")],
    sortField: "added",
    sortOrder: "desc",
    limit: String(LIMIT_DEFAULT),
  };
}

// ---- validation and conversion ---------------------------------------------------------------

const NUM_LIMIT = 1e9;

function parseNum(s: string): number | null {
  if (s.trim() === "") return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

export interface RuleResult {
  rule: SmartRule | null;
  error: string | null;
}

/** One rule row to an API rule, or the message to show next to it. */
export function buildRule(d: RuleDraft): RuleResult {
  const fail = (error: string): RuleResult => ({ rule: null, error });
  const ok = (rule: SmartRule): RuleResult => ({ rule, error: null });
  const kind = valueKind(d.field, d.op);

  if (!opsFor(d.field).includes(d.op)) return fail("Pick an operator.");

  if (kind === "text") {
    if (d.text.trim() === "") return fail("Enter a value.");
    return ok({
      field: d.field as "genre",
      op: d.op as "is",
      value: d.text.trim(),
    });
  }
  if (kind === "number") {
    const a = parseNum(d.a);
    if (a === null) return fail("Enter a number.");
    if (Math.abs(a) > NUM_LIMIT) return fail("That number is too large.");
    if (d.op === "between") {
      const b = parseNum(d.b);
      if (b === null) return fail("Enter both numbers.");
      if (Math.abs(b) > NUM_LIMIT) return fail("That number is too large.");
      if (a > b) return fail("The first number can't be bigger than the second.");
      return ok({ field: d.field as "year", op: "between", value: [a, b] });
    }
    return ok({ field: d.field as "year", op: d.op as "eq", value: a });
  }
  if (kind === "days") {
    const n = parseNum(d.a);
    if (n === null || !Number.isInteger(n) || n < 1 || n > DAYS_MAX) {
      return fail(`Enter a whole number of days from 1 to ${DAYS_MAX}.`);
    }
    return ok({ field: d.field as "added", op: d.op as "inLastDays", value: n });
  }
  if (kind === "none") return ok({ field: "lastPlayed", op: "never" });
  if (kind === "bool") return ok({ field: "liked", op: "is", value: d.flag });
  if (kind === "library") {
    if (d.text === "") return fail("Pick a library.");
    return ok({ field: "library", op: d.op as "is", value: d.text });
  }
  if (!(ALBUM_TYPES as readonly string[]).includes(d.text)) return fail("Pick an album type.");
  return ok({ field: "albumType", op: d.op as "is", value: d.text as "album" });
}

export interface DraftCheck {
  rules: SmartRules | null;
  name: string | null;
  /** One entry per rule row: the message, or null when the row is fine. */
  ruleErrors: (string | null)[];
  limit: string | null;
  /** True when the rules and limit are valid (the name does not matter for a preview). */
  rulesValid: boolean;
}

export function checkDraft(d: EditorDraft): DraftCheck {
  const built = d.rules.map(buildRule);
  const ruleErrors = built.map((r) => r.error);
  let limitError: string | null = null;
  const limit = parseNum(d.limit);
  if (limit === null || !Number.isInteger(limit) || limit < 1 || limit > LIMIT_MAX) {
    limitError = `Limit must be a whole number from 1 to ${LIMIT_MAX}.`;
  }
  const count = d.rules.length;
  const countError = count < 1 || count > MAX_RULES;
  const rulesValid = !countError && ruleErrors.every((e) => e === null) && limitError === null;
  const rules: SmartRules | null = rulesValid
    ? {
        match: d.match,
        rules: built.map((r) => r.rule as SmartRule),
        sort: { field: d.sortField, order: d.sortOrder },
        limit: limit as number,
      }
    : null;
  return {
    rules,
    name: d.name.trim() === "" ? "Give the playlist a name." : null,
    ruleErrors,
    limit: limitError,
    rulesValid,
  };
}

/** Load saved rules into the editor. */
export function draftFromRules(name: string, r: SmartRules): EditorDraft {
  return {
    name,
    match: r.match,
    rules: r.rules.map(ruleToDraft),
    sortField: r.sort.field,
    sortOrder: r.sort.order,
    limit: String(r.limit),
  };
}

function ruleToDraft(r: SmartRule): RuleDraft {
  const base = newRule(r.field);
  base.op = r.op;
  if (r.field === "liked") return { ...base, flag: r.value };
  if (r.op === "never") return base;
  if (r.field === "year" || r.field === "plays" || r.field === "durationSec") {
    if (r.op === "between") return { ...base, a: String(r.value[0]), b: String(r.value[1]) };
    return { ...base, a: String(r.value) };
  }
  if (r.field === "added" || r.field === "lastPlayed") return { ...base, a: String(r.value) };
  return { ...base, text: String(r.value) };
}

// ---- starter templates -----------------------------------------------------------------------

export interface Template {
  id: string;
  label: string;
  build: () => Omit<EditorDraft, "name">;
}

const tpl = (
  match: "all" | "any",
  rules: RuleDraft[],
  sortField: EditorDraft["sortField"],
  sortOrder: EditorDraft["sortOrder"],
): Omit<EditorDraft, "name"> => ({
  match,
  rules,
  sortField,
  sortOrder,
  limit: String(LIMIT_DEFAULT),
});

export const TEMPLATES: Template[] = [
  {
    id: "most-played",
    label: "Most played",
    build: () => tpl("all", [newRule("plays", { op: "gt", a: "4" })], "plays", "desc"),
  },
  {
    id: "never-played",
    label: "Never played",
    build: () => tpl("all", [newRule("lastPlayed", { op: "never" })], "added", "desc"),
  },
  {
    id: "added-this-month",
    label: "Added this month",
    build: () => tpl("all", [newRule("added", { op: "inLastDays", a: "30" })], "added", "desc"),
  },
  {
    id: "liked-in-genre",
    label: "Liked in a genre",
    build: () =>
      tpl(
        "all",
        [newRule("liked", { op: "is", flag: true }), newRule("genre", { op: "is", text: "" })],
        "added",
        "desc",
      ),
  },
  {
    id: "forgotten-favourites",
    label: "Forgotten favourites",
    build: () =>
      tpl(
        "all",
        [
          newRule("plays", { op: "gt", a: "4" }),
          newRule("lastPlayed", { op: "notInLastDays", a: "180" }),
        ],
        "plays",
        "desc",
      ),
  },
];

/** Fill the editor from a template, keeping the name the user has typed. */
export function applyTemplate(d: EditorDraft, t: Template): EditorDraft {
  // Keep a name the member typed; otherwise name the playlist after the template.
  const typed = d.name.trim() !== "" && !TEMPLATES.some((x) => x.label === d.name.trim());
  return { name: typed ? d.name : t.label, ...t.build() };
}

/** The message to show for a failed save or preview, in plain words. */
export function plainError(err: unknown, fallback: string): string {
  const e = err as { isNetwork?: boolean; code?: string; message?: string } | null;
  if (e?.isNetwork) return "You're offline.";
  if (e?.code === "name_taken") return "You already have a playlist with that name.";
  if (e?.code === "playlist_limit") return "You have reached the playlist limit.";
  if (e?.message && e.message !== e.code && e.message !== "request failed") return e.message;
  return fallback;
}
