import { describe, expect, it } from "vitest";
import { limitToolSchemaDepth, omitInvalidSchemaPatterns } from "./portableSchemaPatterns";

// Actual double-escaped MCP email pattern rejected by the model API in native
// Muse 1.4.7 child runs, before their first model reply.
const rejectedPattern =
  '^(([^<>()\\[\\]\\\\.,;:\\s@"]+(\\.[^<>()\\[\\]\\\\.,;:\\s@"]+)*)|(".+"))@((\\[[0-9]{1,3}\\.[0-9]{1,3}\\.[0-9]{1,3}\\.[0-9]{1,3}])|(([a-zA-Z\\-0-9]+\\.)+[a-zA-Z]{2,}))$';

describe("portable MCP schema patterns", () => {
  describe("omitInvalidSchemaPatterns", () => {
    it("omits the rejected pattern through nested schemas without mutating the upstream contract", () => {
      const schema = {
        type: "object",
        properties: {
          email: { type: "string", format: "email", pattern: rejectedPattern },
          pattern: { type: "string", pattern: "^[a-z]+$" },
          contacts: {
            type: "array",
            items: { anyOf: [{ $ref: "#/$defs/email" }, { type: "string", pattern: "[" }] },
          },
        },
        $defs: { email: { type: "string", pattern: rejectedPattern } },
        required: ["email"],
        additionalProperties: false,
        default: { pattern: "[" },
        examples: [{ pattern: "[" }],
      };
      const before = structuredClone(schema);
      const result = omitInvalidSchemaPatterns(schema);
      expect(result).toEqual({
        type: "object",
        properties: {
          email: { type: "string", format: "email" },
          pattern: { type: "string", pattern: "^[a-z]+$" },
          contacts: {
            type: "array",
            items: { anyOf: [{ $ref: "#/$defs/email" }, { type: "string" }] },
          },
        },
        $defs: { email: { type: "string" } },
        required: ["email"],
        additionalProperties: false,
        default: { pattern: "[" },
        examples: [{ pattern: "[" }],
      });
      expect(schema).toEqual(before);
    });

    // retains valid Unicode patterns, boolean schemas, and tuple items.
    it("nested schemas with boolean items and Unicode patterns", () => {
      expect(
        omitInvalidSchemaPatterns({
          items: [false, { pattern: "[" }],
          not: true,
          if: { pattern: "[" },
          then: { pattern: "^\\p{L}+$" },
        }),
      ).toEqual({
        items: [false, {}],
        not: true,
        if: {},
        then: { pattern: "^\\p{L}+$" },
      });
    });
  });

  describe("limitToolSchemaDepth", () => {
    function nested(
      levels: number,
      kind: "object" | "array" = "object",
      leaf: unknown = { type: "string" },
    ): unknown {
      let schema: unknown = leaf;
      for (let i = 0; i < levels; i += 1) {
        schema =
          kind === "object"
            ? { type: "object", properties: { x: schema }, required: ["x"] }
            : { type: "array", items: schema };
      }
      return schema;
    }

    const seeOriginalSchema = {
      description: "See the original input schema in the tool description.",
    };

    it("keeps ten nested object schemas without mutating the source", () => {
      const valid = { inputSchema: nested(10, "object"), description: "fixture" };
      const before = structuredClone(valid);
      expect(limitToolSchemaDepth(valid, 10)).toBe(valid);
      expect(valid).toEqual(before);
    });

    it("limits the eleventh nested object schema without mutating the source", () => {
      const tool = { inputSchema: nested(11, "object"), description: "fixture" };
      const before = structuredClone(tool);
      const result = limitToolSchemaDepth(tool, 10);
      expect(result).toEqual({
        inputSchema: nested(10, "object", seeOriginalSchema),
        description: `fixture\n\nOriginal input JSON schema (the tool server is responsible for validating arguments):\n${JSON.stringify(tool.inputSchema)}`,
      });
      expect(tool).toEqual(before);
    });

    it("keeps ten nested array schemas without mutating the source", () => {
      const valid = { inputSchema: nested(10, "array"), description: "fixture" };
      const before = structuredClone(valid);
      expect(limitToolSchemaDepth(valid, 10)).toBe(valid);
      expect(valid).toEqual(before);
    });

    it("limits the eleventh nested array schema without mutating the source", () => {
      const tool = { inputSchema: nested(11, "array"), description: "fixture" };
      const before = structuredClone(tool);
      const result = limitToolSchemaDepth(tool, 10);
      expect(result).toEqual({
        inputSchema: nested(10, "array", seeOriginalSchema),
        description: `fixture\n\nOriginal input JSON schema (the tool server is responsible for validating arguments):\n${JSON.stringify(tool.inputSchema)}`,
      });
      expect(tool).toEqual(before);
    });

    it("follows references at their use site and preserves unrelated schema data", () => {
      const schema = {
        type: "object",
        properties: {
          deep: { $ref: "#/$defs/deep" },
          shallow: { $ref: "#/$defs/shallow" },
        },
        required: ["deep"],
        $defs: { deep: nested(10), shallow: nested(2) },
        examples: [{ properties: { x: nested(12) } }],
      };
      const result = limitToolSchemaDepth({ inputSchema: schema, description: "fixture" }, 10);
      expect(result).toEqual({
        inputSchema: {
          type: "object",
          properties: {
            deep: seeOriginalSchema,
            shallow: { $ref: "#/$defs/shallow" },
          },
          required: ["deep"],
          $defs: { deep: nested(10), shallow: nested(2) },
          examples: [{ properties: { x: nested(12) } }],
        },
        description: `fixture\n\nOriginal input JSON schema (the tool server is responsible for validating arguments):\n${JSON.stringify(schema)}`,
      });
    });

    it("does not count unions as containers", () => {
      let union: unknown = { type: "string" };
      for (let i = 0; i < 12; i += 1) union = { anyOf: [union, { type: "null" }] };
      const tool = { inputSchema: { type: "object", properties: { union } } };
      expect(limitToolSchemaDepth(tool, 10)).toBe(tool);
    });

    it("bounds recursive references", () => {
      const recursive = {
        inputSchema: { type: "object", properties: { next: { $ref: "#" } } },
      };
      const result = limitToolSchemaDepth(recursive, 10);
      expect(result).toEqual({
        inputSchema: {
          type: "object",
          properties: { next: seeOriginalSchema },
        },
        description: `Original input JSON schema (the tool server is responsible for validating arguments):\n${JSON.stringify(recursive.inputSchema)}`,
      });
    });

    it("handles reused references without expanding each occurrence", () => {
      const definitions: Record<string, unknown> = { d0: { type: "string" } };
      for (let i = 1; i <= 30; i += 1) {
        const ref = `#/$defs/d${i - 1}`;
        definitions[`d${i}`] = { anyOf: [{ $ref: ref }, { $ref: ref }] };
      }
      const tool = {
        inputSchema: {
          type: "object",
          properties: { value: { $ref: "#/$defs/d30" } },
          $defs: definitions,
        },
      };
      expect(limitToolSchemaDepth(tool, 10)).toBe(tool);
    });

    it.each(["#Deep", "#/$defs/deep%20schema", "#/$defs/missing", "https://example.test/schema"])(
      "does not send an unsupported or unresolved reference to the gateway: %s",
      (ref) => {
        const tool = {
          inputSchema: {
            type: "object",
            properties: { value: { $ref: ref } },
            $defs: { "deep schema": nested(10) },
          },
          description: "fixture",
        };
        const result = limitToolSchemaDepth(tool, 10);
        expect(result).toEqual({
          inputSchema: {
            type: "object",
            properties: { value: seeOriginalSchema },
            $defs: { "deep schema": nested(10) },
          },
          description: `fixture\n\nOriginal input JSON schema (the tool server is responsible for validating arguments):\n${JSON.stringify(tool.inputSchema)}`,
        });
      },
    );

    it("keeps a root schema an object when its reference cannot be resolved", () => {
      const inputSchema = { type: "object", $ref: "#missing" };
      const result = limitToolSchemaDepth({ inputSchema }, 10);
      expect(result).toEqual({
        inputSchema: {
          type: "object",
          description: "See the original input schema in the tool description.",
        },
        description: `Original input JSON schema (the tool server is responsible for validating arguments):\n${JSON.stringify(inputSchema)}`,
      });
    });

    it.each(["$dynamicRef", "$recursiveRef"])("bounds %s references", (key) => {
      const tool = { inputSchema: { type: "object", properties: { value: { [key]: "#node" } } } };
      const result = limitToolSchemaDepth(tool, 10);
      expect(result).toEqual({
        inputSchema: {
          type: "object",
          properties: { value: seeOriginalSchema },
        },
        description: `Original input JSON schema (the tool server is responsible for validating arguments):\n${JSON.stringify(tool.inputSchema)}`,
      });
    });
  });
});
