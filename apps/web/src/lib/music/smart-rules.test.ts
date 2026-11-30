import type { SmartRules } from "@soundbucket/api";
import { SmartRules as SmartRulesSchema } from "@soundbucket/api";
import { describe, expect, it } from "vitest";
import {
  applyTemplate,
  buildRule,
  checkDraft,
  draftFromRules,
  type EditorDraft,
  FIELDS,
  newDraft,
  newRule,
  opsFor,
  plainError,
  type RuleField,
  TEMPLATES,
  valueKind,
  withField,
} from "./smart-rules";

const draftWith = (over: Partial<EditorDraft>): EditorDraft => ({
  ...newDraft(),
  name: "Mix",
  ...over,
});

describe("operators per field", () => {
  it("offers only the operators the API accepts for each field", () => {
    expect(opsFor("genre")).toEqual(["contains", "notContains", "is", "isNot"]);
    expect(opsFor("title")).toEqual(["contains", "notContains", "is", "isNot"]);
    expect(opsFor("year")).toEqual(["eq", "lt", "gt", "between"]);
    expect(opsFor("plays")).toEqual(["eq", "lt", "gt", "between"]);
    expect(opsFor("added")).toEqual(["inLastDays", "notInLastDays"]);
    expect(opsFor("lastPlayed")).toEqual(["inLastDays", "notInLastDays", "never"]);
    expect(opsFor("liked")).toEqual(["is"]);
    expect(opsFor("library")).toEqual(["is", "isNot"]);
    expect(opsFor("albumType")).toEqual(["is", "isNot"]);
  });

  it("every field's first operator builds a rule the API schema accepts", () => {
    for (const { field } of FIELDS) {
      const text = field === "library" ? "lib1" : field === "albumType" ? "ep" : "x";
      const r = newRule(field, { text, a: "5", b: "9" });
      const { rule, error } = buildRule(r);
      expect(error, field).toBeNull();
      expect(
        SmartRulesSchema.safeParse({
          match: "all",
          rules: [rule],
          sort: { field: "added", order: "desc" },
          limit: 100,
        }).success,
        field,
      ).toBe(true);
    }
  });

  it("picks the value control from the field and operator", () => {
    const kinds: [RuleField, string, string][] = [
      ["genre", "contains", "text"],
      ["year", "gt", "number"],
      ["durationSec", "between", "number"],
      ["added", "inLastDays", "days"],
      ["lastPlayed", "notInLastDays", "days"],
      ["lastPlayed", "never", "none"],
      ["liked", "is", "bool"],
      ["library", "isNot", "library"],
      ["albumType", "is", "albumType"],
    ];
    for (const [f, op, k] of kinds) expect(valueKind(f, op), `${f} ${op}`).toBe(k);
  });

  it("switching field resets the operator and values but keeps the row id", () => {
    const r = newRule("plays", { op: "gt", a: "4" });
    const next = withField(r, "genre");
    expect(next.id).toBe(r.id);
    expect(next.op).toBe("contains");
    expect(next.a).toBe("");
  });
});

describe("buildRule", () => {
  it("trims text and rejects an empty value", () => {
    expect(buildRule(newRule("genre", { op: "is", text: "  Jazz " })).rule).toEqual({
      field: "genre",
      op: "is",
      value: "Jazz",
    });
    expect(buildRule(newRule("artist", { text: "  " })).error).toBe("Enter a value.");
  });

  it("builds numbers and rejects blanks and non-numbers", () => {
    expect(buildRule(newRule("plays", { op: "gt", a: "4" })).rule).toEqual({
      field: "plays",
      op: "gt",
      value: 4,
    });
    expect(buildRule(newRule("year", { op: "eq", a: "" })).error).toBe("Enter a number.");
    expect(buildRule(newRule("year", { op: "eq", a: "abc" })).error).toBe("Enter a number.");
  });

  it("between needs two numbers with min <= max", () => {
    expect(buildRule(newRule("year", { op: "between", a: "1990", b: "1999" })).rule).toEqual({
      field: "year",
      op: "between",
      value: [1990, 1999],
    });
    expect(buildRule(newRule("year", { op: "between", a: "1990", b: "1990" })).error).toBeNull();
    expect(buildRule(newRule("year", { op: "between", a: "2000", b: "1990" })).error).toMatch(
      /bigger than the second/,
    );
    expect(buildRule(newRule("year", { op: "between", a: "2000", b: "" })).error).toBe(
      "Enter both numbers.",
    );
  });

  it("days must be whole numbers from 1 to 3650", () => {
    const days = (a: string) => buildRule(newRule("added", { op: "inLastDays", a }));
    expect(days("30").rule).toEqual({ field: "added", op: "inLastDays", value: 30 });
    expect(days("1").error).toBeNull();
    expect(days("3650").error).toBeNull();
    for (const bad of ["0", "3651", "2.5", "", "-4"])
      expect(days(bad).error, bad).toMatch(/1 to 3650/);
  });

  it("never needs no value; liked carries its toggle; library and album type are required", () => {
    expect(buildRule(newRule("lastPlayed", { op: "never" })).rule).toEqual({
      field: "lastPlayed",
      op: "never",
    });
    expect(buildRule(newRule("liked", { flag: false })).rule).toEqual({
      field: "liked",
      op: "is",
      value: false,
    });
    expect(buildRule(newRule("library")).error).toBe("Pick a library.");
    expect(buildRule(newRule("library", { text: "m1", op: "isNot" })).rule).toEqual({
      field: "library",
      op: "isNot",
      value: "m1",
    });
    expect(buildRule(newRule("albumType")).rule).toEqual({
      field: "albumType",
      op: "is",
      value: "album",
    });
  });
});

describe("checkDraft", () => {
  it("builds the request body for a valid draft", () => {
    const d = draftWith({
      match: "any",
      rules: [newRule("genre", { text: "Rock" }), newRule("plays", { op: "gt", a: "2" })],
      sortField: "plays",
      sortOrder: "asc",
      limit: "50",
    });
    const c = checkDraft(d);
    expect(c.rulesValid).toBe(true);
    expect(c.name).toBeNull();
    expect(c.rules).toEqual({
      match: "any",
      rules: [
        { field: "genre", op: "contains", value: "Rock" },
        { field: "plays", op: "gt", value: 2 },
      ],
      sort: { field: "plays", order: "asc" },
      limit: 50,
    });
  });

  it("flags an empty name without invalidating the rules (a preview needs no name)", () => {
    const c = checkDraft(draftWith({ name: "  ", rules: [newRule("genre", { text: "Rock" })] }));
    expect(c.name).toMatch(/name/);
    expect(c.rulesValid).toBe(true);
  });

  it("reports an error per invalid rule row and builds nothing", () => {
    const c = checkDraft(
      draftWith({ rules: [newRule("genre", { text: "Rock" }), newRule("year", { op: "eq" })] }),
    );
    expect(c.ruleErrors).toEqual([null, "Enter a number."]);
    expect(c.rules).toBeNull();
    expect(c.rulesValid).toBe(false);
  });

  it("limits the limit to 1 to 500 whole songs", () => {
    for (const bad of ["0", "501", "1.5", ""]) {
      const c = checkDraft(draftWith({ rules: [newRule("genre", { text: "a" })], limit: bad }));
      expect(c.limit, bad).toMatch(/1 to 500/);
      expect(c.rules).toBeNull();
    }
    expect(
      checkDraft(draftWith({ rules: [newRule("genre", { text: "a" })], limit: "500" })).limit,
    ).toBeNull();
  });

  it("allows 1 to 20 rules", () => {
    const many = Array.from({ length: 21 }, () => newRule("genre", { text: "a" }));
    expect(checkDraft(draftWith({ rules: many })).rulesValid).toBe(false);
    expect(checkDraft(draftWith({ rules: many.slice(0, 20) })).rulesValid).toBe(true);
    expect(checkDraft(draftWith({ rules: [] })).rulesValid).toBe(false);
  });
});

describe("draftFromRules", () => {
  it("round-trips every rule shape through the editor", () => {
    const rules: SmartRules = {
      match: "any",
      rules: [
        { field: "genre", op: "isNot", value: "Pop" },
        { field: "year", op: "between", value: [1980, 1989] },
        { field: "plays", op: "lt", value: 3 },
        { field: "added", op: "inLastDays", value: 30 },
        { field: "lastPlayed", op: "never" },
        { field: "lastPlayed", op: "notInLastDays", value: 90 },
        { field: "liked", op: "is", value: false },
        { field: "library", op: "is", value: "m1" },
        { field: "albumType", op: "isNot", value: "single" },
      ],
      sort: { field: "random", order: "desc" },
      limit: 250,
    };
    const c = checkDraft(draftFromRules("Mix", rules));
    expect(c.rules).toEqual(rules);
    expect(c.name).toBeNull();
  });
});

describe("templates", () => {
  const tpl = (id: string) => TEMPLATES.find((t) => t.id === id) as (typeof TEMPLATES)[number];

  it("offers the five starters", () => {
    expect(TEMPLATES.map((t) => t.label)).toEqual([
      "Most played",
      "Never played",
      "Added this month",
      "Liked in a genre",
      "Forgotten favourites",
    ]);
  });

  it("keeps the typed name and fills the rest", () => {
    const d = applyTemplate(draftWith({ name: "Keep me" }), tpl("most-played"));
    expect(d.name).toBe("Keep me");
    const c = checkDraft(d);
    expect(c.rules?.rules).toEqual([{ field: "plays", op: "gt", value: 4 }]);
    expect(c.rules?.sort).toEqual({ field: "plays", order: "desc" });
  });

  it("names the playlist after the template unless the member typed a name", () => {
    expect(applyTemplate(draftWith({ name: "" }), tpl("most-played")).name).toBe("Most played");
    const swapped = applyTemplate(
      applyTemplate(draftWith({ name: "" }), tpl("most-played")),
      tpl("never-played"),
    );
    expect(swapped.name).toBe("Never played");
    expect(applyTemplate(draftWith({ name: "Mine" }), tpl("never-played")).name).toBe("Mine");
  });

  it("Never played, Added this month and Forgotten favourites build valid rules", () => {
    const base = draftWith({});
    expect(checkDraft(applyTemplate(base, tpl("never-played"))).rules?.rules).toEqual([
      { field: "lastPlayed", op: "never" },
    ]);
    const added = checkDraft(applyTemplate(base, tpl("added-this-month"))).rules;
    expect(added?.rules).toEqual([{ field: "added", op: "inLastDays", value: 30 }]);
    expect(added?.sort).toEqual({ field: "added", order: "desc" });
    const forgotten = checkDraft(applyTemplate(base, tpl("forgotten-favourites"))).rules;
    expect(forgotten?.match).toBe("all");
    expect(forgotten?.rules).toEqual([
      { field: "plays", op: "gt", value: 4 },
      { field: "lastPlayed", op: "notInLastDays", value: 180 },
    ]);
  });

  it("Liked in a genre leaves the genre empty for the user to fill", () => {
    const d = applyTemplate(draftWith({}), tpl("liked-in-genre"));
    expect(d.rules.map((r) => r.field)).toEqual(["liked", "genre"]);
    const c = checkDraft(d);
    expect(c.ruleErrors).toEqual([null, "Enter a value."]);
  });
});

describe("plainError", () => {
  it("speaks plainly about offline, name clashes and server messages", () => {
    expect(plainError({ isNetwork: true }, "x")).toBe("You're offline.");
    expect(plainError({ code: "name_taken", message: "name_taken" }, "x")).toMatch(/already have/);
    expect(plainError({ code: "bad_rules", message: "Library is not available." }, "x")).toBe(
      "Library is not available.",
    );
    expect(plainError({ code: "unknown", message: "unknown" }, "Fallback")).toBe("Fallback");
    expect(plainError(new Error("request failed"), "Fallback")).toBe("Fallback");
  });
});
