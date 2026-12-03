import { describe, expect, it } from "vitest";
import {
  evaluateNativeVisualValue,
  MAX_NATIVE_VISUAL_BYTES,
  NATIVE_VISUAL_FORMAT_VERSION,
  nativeVisualInputValue,
  parseNativeVisual,
  type NativeVisualInput,
  type NativeVisualValue,
} from "./nativeVisuals";

const seatsInput: NativeVisualInput = {
  id: "seats",
  label: "Seats",
  min: 1,
  max: 100,
  step: 1,
  value: 25,
};

function document(value: unknown = { op: "multiply", args: [{ input: "seats" }, 16] }) {
  return {
    inputs: [seatsInput],
    blocks: [{ type: "outputs", items: [{ label: "Monthly total", value }] }],
  };
}

it("keeps the native visual wire format at version 1", () => {
  expect(NATIVE_VISUAL_FORMAT_VERSION).toBe(1);
});

describe("parseNativeVisual", () => {
  it("parses a bounded calculator document", () => {
    expect(parseNativeVisual(JSON.stringify(document()))).toEqual({
      ok: true,
      spec: {
        inputs: [seatsInput],
        blocks: [
          {
            type: "outputs",
            items: [
              {
                label: "Monthly total",
                value: { op: "multiply", args: [{ input: "seats" }, 16] },
              },
            ],
          },
        ],
      },
    });
  });

  it.each([
    "seats * 16",
    { op: "eval", args: [1, 2] },
    { op: ["add"], args: [1, 2] },
    { op: { toString: "add" }, args: [1, 2] },
    { op: "add", args: [1] },
    { input: "missing" },
    { input: "seats", path: "constructor" },
    { output: "previous" },
    { op: "add", args: [1, 2], action: "fetch" },
    1e13,
    null,
  ])("rejects unsupported expressions or nonfinite/unbounded literals: %j", (value) => {
    expect(parseNativeVisual(JSON.stringify(document(value)))).toEqual({
      ok: false,
      reason: "invalid",
    });
  });

  it.each<[string, string]>([
    ["rejects a root html key", JSON.stringify({ ...document(), html: "<script>run()</script>" })],
    ["rejects null inputs", JSON.stringify({ ...document(), inputs: null })],
    ["rejects a root version key", JSON.stringify({ ...document(), version: 2 })],
    [
      "rejects an iframe block",
      JSON.stringify({
        ...document(),
        blocks: [{ type: "iframe", src: "http://127.0.0.1" }],
      }),
    ],
    [
      "rejects an outputs block onClick handler",
      JSON.stringify({
        ...document(),
        blocks: [{ type: "outputs", onClick: "run()", items: [{ label: "Value", value: 1 }] }],
      }),
    ],
    [
      "rejects a currency format with a bad code",
      JSON.stringify({
        ...document(),
        blocks: [
          {
            type: "outputs",
            items: [
              {
                label: "Value",
                value: 1,
                format: { style: "currency", currency: "bad!" },
              },
            ],
          },
        ],
      }),
    ],
    [
      "rejects a decimal format with a currency",
      JSON.stringify({
        ...document(),
        blocks: [
          {
            type: "outputs",
            items: [
              {
                label: "Value",
                value: 1,
                format: { style: "decimal", currency: "USD" },
              },
            ],
          },
        ],
      }),
    ],
    ["rejects a __proto__ key", '{"blocks":[],"__proto__":{"polluted":true}}'],
  ])("%s", (_name, source) => {
    expect(parseNativeVisual(source)).toEqual({ ok: false, reason: "invalid" });
  });

  it("parses chart and table blocks and preserves text as data", () => {
    const chart = {
      type: "chart",
      kind: "line",
      labels: ["Jan", "Feb"],
      series: [{ label: "Total", values: [1, 2] }],
    };
    const table = {
      type: "table",
      columns: [{ label: "Text" }, { label: "Value" }],
      rows: [["<img src=x onerror=run()>", 3]],
    };
    expect(parseNativeVisual(JSON.stringify({ blocks: [chart, table] }))).toEqual({
      ok: true,
      spec: { inputs: [], blocks: [chart, table] },
    });
  });

  it("rejects a chart series that does not match its labels", () => {
    expect(
      parseNativeVisual(
        JSON.stringify({
          blocks: [
            {
              type: "chart",
              kind: "line",
              labels: ["Jan", "Feb"],
              series: [{ label: "Total", values: [1] }],
            },
          ],
        }),
      ),
    ).toEqual({ ok: false, reason: "invalid" });
  });

  it("rejects a table row that does not match its columns", () => {
    expect(
      parseNativeVisual(
        JSON.stringify({
          blocks: [
            {
              type: "table",
              columns: [{ label: "Text" }, { label: "Value" }],
              rows: [[1]],
            },
          ],
        }),
      ),
    ).toEqual({ ok: false, reason: "invalid" });
  });

  it.each<[string, unknown[]]>([
    ["rejects duplicate inputs", [seatsInput, seatsInput]],
    ["rejects a zero step", [{ ...seatsInput, step: 0 }]],
    ["rejects equal min and max", [{ ...seatsInput, min: 100 }]],
    ["rejects a default off the step grid", [{ ...seatsInput, value: 1.5 }]],
    ["rejects a default above max", [{ ...seatsInput, value: 101 }]],
    ["rejects a step below the range granularity", [{ ...seatsInput, step: 0.000001 }]],
    ["rejects an id outside the identifier grammar", [{ ...seatsInput, id: "a.b" }]],
    [
      "rejects more than eight inputs",
      Array.from({ length: 9 }, (_, index) => ({ ...seatsInput, id: `n${index}` })),
    ],
  ])("%s", (_name, inputs) => {
    expect(parseNativeVisual(JSON.stringify({ ...document(), inputs }))).toEqual({
      ok: false,
      reason: "invalid",
    });
  });

  it("rejects a source over the UTF-8 byte limit", () => {
    expect(parseNativeVisual(" ".repeat(MAX_NATIVE_VISUAL_BYTES + 1))).toEqual({
      ok: false,
      reason: "too-large",
    });
  });

  it("rejects a multibyte source over the UTF-8 byte limit", () => {
    expect(parseNativeVisual('"' + "😀".repeat(MAX_NATIVE_VISUAL_BYTES / 4) + '"')).toEqual({
      ok: false,
      reason: "too-large",
    });
  });

  it("rejects JSON nested past the depth limit", () => {
    expect(parseNativeVisual("[".repeat(40) + "0" + "]".repeat(40))).toEqual({
      ok: false,
      reason: "invalid",
    });
  });

  it("rejects an expression nested past the depth limit", () => {
    let nested: NativeVisualValue = 1;
    for (let i = 0; i < 14; i++) nested = { op: "add", args: [nested, 1] };
    expect(parseNativeVisual(JSON.stringify(document(nested)))).toEqual({
      ok: false,
      reason: "invalid",
    });
  });

  it("rejects a document over the value-slot limit", () => {
    const block = {
      type: "table",
      columns: Array.from({ length: 8 }, () => ({ label: "Cell" })),
      rows: Array.from({ length: 100 }, () => Array.from({ length: 8 }, () => 1)),
    };
    expect(parseNativeVisual(JSON.stringify({ blocks: [block, block] }))).toEqual({
      ok: false,
      reason: "invalid",
    });
  });

  it("rejects more than six blocks", () => {
    expect(
      parseNativeVisual(
        JSON.stringify({ blocks: Array.from({ length: 7 }, () => document().blocks[0]) }),
      ),
    ).toEqual({ ok: false, reason: "invalid" });
  });
});

describe("evaluateNativeVisualValue", () => {
  it("multiplies an input reference by a literal", () => {
    expect(
      evaluateNativeVisualValue(
        { op: "multiply", args: [{ input: "seats" }, 16] },
        new Map([["seats", 25]]),
      ),
    ).toBe(400);
  });

  it.each<[string, NativeVisualValue, number | null]>([
    ["division by zero yields null", { op: "divide", args: [1, 0] }, null],
    ["a product beyond the result limit yields null", { op: "multiply", args: [1e12, 1e12] }, null],
    ["an unknown input yields null", { input: "missing" }, null],
    [
      "a nested division by zero yields null",
      { op: "add", args: [{ op: "divide", args: [1, 0] }, 2] },
      null,
    ],
    ["min yields the smaller operand", { op: "min", args: [3, 2] }, 2],
    ["max yields the larger operand", { op: "max", args: [3, 2] }, 3],
    ["subtract yields the difference", { op: "subtract", args: [3, 2] }, 1],
  ])("%s", (_name, value, expected) => {
    expect(evaluateNativeVisualValue(value, new Map([["seats", 25]]))).toBe(expected);
  });
});

describe("nativeVisualInputValue", () => {
  it("accepts an in-range value on the step grid", () => {
    expect(nativeVisualInputValue(seatsInput, 30)).toBe(30);
  });

  it.each<[string, unknown]>([
    ["NaN falls back to the declared value", NaN],
    ["Infinity falls back to the declared value", Infinity],
    ["a negative value falls back to the declared value", -1],
    ["a value above max falls back to the declared value", 101],
    ["a value off the step grid falls back to the declared value", 25.5],
    ["a numeric string falls back to the declared value", "30"],
    ["null falls back to the declared value", null],
  ])("%s", (_name, value) => {
    expect(nativeVisualInputValue(seatsInput, value)).toBe(25);
  });
});
