import { Ajv2020 } from "ajv/dist/2020.js";
import { describe, expect, it } from "vitest";
import { ALL_TOOLS, schemasOf } from "../../src/mcp/server.js";

// MCP clients (Claude Code among them) validate tool schemas as JSON Schema 2020-12 and drop a
// tool whose schema does not compile. A draft-7 tuple (`items: [..]`) once hid the smart-playlist tools.
describe("MCP tool JSON Schemas", () => {
  const ajv = new Ajv2020({ strict: false, validateFormats: false });

  for (const t of ALL_TOOLS) {
    it(`${t.name} compiles as 2020-12`, () => {
      const s = schemasOf(t);
      expect(() => ajv.compile(s.input as object)).not.toThrow();
      if (s.output) expect(() => ajv.compile(s.output as object)).not.toThrow();
      expect(JSON.stringify(s)).not.toMatch(/"items":\[/);
    });
  }

  it("accepts a between rule and rejects a one-number range", () => {
    const tool = ALL_TOOLS.find((t) => t.name === "preview_smart_playlist");
    if (!tool) throw new Error("preview_smart_playlist missing");
    const validate = ajv.compile(schemasOf(tool).input as object);
    const args = (value: unknown) => ({
      rules: {
        match: "all",
        rules: [{ field: "year", op: "between", value }],
        sort: { field: "year", order: "asc" },
      },
    });
    expect(validate(args([1990, 1999]))).toBe(true);
    expect(validate(args([1990]))).toBe(false);
  });
});
