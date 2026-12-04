import { describe, expect, it } from "vitest";
import {
  compactResultCanContinue,
  compactResultPrompt,
  parseCompactResult,
  type CompactResult,
} from "./compactResult";

function result(overrides: Partial<CompactResult> = {}): CompactResult {
  return {
    version: 1,
    outcome: "completed",
    summary: "Updated the parser and verified malformed input handling.",
    changes: ["Reject malformed records."],
    checks: [{ command: "pnpm exec vitest run parser.test.ts", result: "passed" }],
    findings: [],
    risks: [],
    evidence: ["tmp/check-output.txt"],
    ...overrides,
  };
}

function envelope(value: unknown): string {
  return `\`\`\`crossagents-result\n${JSON.stringify(value)}\n\`\`\``;
}

describe("compactResultPrompt", () => {
  it("preserves the task and requests worker-authored evidence without critical-data truncation", () => {
    expect(compactResultPrompt("Review src/parser.ts.")).toBe(`Review src/parser.ts.

Author your own compact result from the work you actually performed; the parent will not summarize it with another model. End your final message with exactly one fenced crossagents-result JSON object and no text after the closing fence:
\`\`\`crossagents-result
{"version":1,"outcome":"completed","summary":"What was accomplished or blocked","changes":[],"checks":[{"command":"actual command or check","result":"passed","details":"optional evidence"}],"findings":[{"severity":"nit","message":"actual finding","reference":"optional file:line or URL"}],"risks":[],"evidence":[]}
\`\`\`
Use outcome completed or blocked; check result passed, failed, or not_run; finding severity important or nit. The example entries are placeholders: replace them with real results, or use empty arrays. All eight top-level fields are required; add no other fields. Only check details and finding reference are optional. Never claim a check passed unless it ran successfully. A listed not_run check blocks automatic continuation; omit checks that do not apply.
changes, risks and evidence are arrays of strings, never objects. Put research conclusions and requirements in summary/evidence; findings describe actual defects. An important finding blocks dependent work, so do not classify an ordinary requirement as a defect.
Aim for at most 500 words, but retain every critical finding and its reference even when that exceeds the word target. Keep full evidence in files or the transcript and include precise references in evidence. Never silently omit important findings, failed checks, risks, or references to fit. The complete fenced envelope must fit 16000 characters; each array permits at most 64 entries, summary at most 4000 characters, and each other string at most 2000 nonblank characters. Invalid or oversized results fail explicitly; they are never treated as success.`);
  });
});

describe("parseCompactResult", () => {
  it("preserves all critical findings, checks, references, and whitespace in accepted fields after transcript text", () => {
    expect(
      parseCompactResult(
        `Long execution transcript\n\`\`\`crossagents-result\n{"version":1,"outcome":"blocked","summary":"Updated the parser and verified malformed input handling.","changes":["Reject malformed records."],"checks":[{"command":"pnpm exec vitest run parser.test.ts","result":"failed","details":"tmp/check-output.txt:19"}],"findings":[{"severity":"important","message":"Records can be lost.","reference":"src/parser.ts:42"}],"risks":["Pending writes have not been verified."],"evidence":[" tmp/report.md ","https://example.com/report"]}\n\`\`\`\n`,
      ),
    ).toEqual({
      result: {
        version: 1,
        outcome: "blocked",
        summary: "Updated the parser and verified malformed input handling.",
        changes: ["Reject malformed records."],
        checks: [
          {
            command: "pnpm exec vitest run parser.test.ts",
            result: "failed",
            details: "tmp/check-output.txt:19",
          },
        ],
        findings: [
          {
            severity: "important",
            message: "Records can be lost.",
            reference: "src/parser.ts:42",
          },
        ],
        risks: ["Pending writes have not been verified."],
        evidence: [" tmp/report.md ", "https://example.com/report"],
      },
    });
  });

  it("preserves all critical findings, checks, references, and whitespace in accepted fields with CRLF line endings", () => {
    expect(
      parseCompactResult(
        `\`\`\`crossagents-result\r\n{"version":1,"outcome":"blocked","summary":"Updated the parser and verified malformed input handling.","changes":["Reject malformed records."],"checks":[{"command":"pnpm exec vitest run parser.test.ts","result":"failed","details":"tmp/check-output.txt:19"}],"findings":[{"severity":"important","message":"Records can be lost.","reference":"src/parser.ts:42"}],"risks":["Pending writes have not been verified."],"evidence":[" tmp/report.md ","https://example.com/report"]}\r\n\`\`\``,
      ),
    ).toEqual({
      result: {
        version: 1,
        outcome: "blocked",
        summary: "Updated the parser and verified malformed input handling.",
        changes: ["Reject malformed records."],
        checks: [
          {
            command: "pnpm exec vitest run parser.test.ts",
            result: "failed",
            details: "tmp/check-output.txt:19",
          },
        ],
        findings: [
          {
            severity: "important",
            message: "Records can be lost.",
            reference: "src/parser.ts:42",
          },
        ],
        risks: ["Pending writes have not been verified."],
        evidence: [" tmp/report.md ", "https://example.com/report"],
      },
    });
  });

  it("reads only the final envelope, even after a large transcript and earlier success sample", () => {
    const final = result({ outcome: "blocked" });
    expect(
      parseCompactResult(`${envelope(result())}\n${"progress\n".repeat(20_000)}${envelope(final)}`),
    ).toEqual({ result: final });
  });

  it.each([
    {
      name: "no result envelope",
      input: "No structured result was written.",
      expected: "Missing final crossagents-result envelope or envelope exceeds 16000 characters.",
    },
    {
      name: "text after the final envelope",
      input: `${envelope(result())}\nAn important failure was found afterward.`,
      expected: "Malformed final crossagents-result envelope; it must end the output.",
    },
    {
      name: "malformed JSON in the final envelope",
      input: `${envelope(result())}\n\`\`\`crossagents-result\n{broken}\n\`\`\``,
      expected: "Malformed compact result JSON.",
    },
    {
      name: "an open final result fence",
      input: `${envelope(result())}\n\`\`\`crossagents-result\n{`,
      expected: "Malformed final crossagents-result envelope; it must end the output.",
    },
    {
      name: "an envelope in a block quote",
      input: `> ${envelope(result()).replaceAll("\n", "\n> ")}`,
      expected: "Missing final crossagents-result envelope or envelope exceeds 16000 characters.",
    },
    {
      name: "an envelope nested in markdown",
      input: `\`\`\`markdown\n${envelope(result())}\n\`\`\``,
      expected: "Malformed compact result JSON.",
    },
    {
      name: "a result using a different fence label",
      input: envelope(result()).replace("crossagents-result", "json"),
      expected: "Missing final crossagents-result envelope or envelope exceeds 16000 characters.",
    },
  ])("$name", ({ input, expected }) => {
    expect(parseCompactResult(input)).toEqual({ error: expected });
  });

  it.each([
    {
      name: "a null result",
      input: null,
      expected: "Invalid compact result: result: Invalid input: expected object, received null",
    },
    {
      name: "an array instead of an object",
      input: [],
      expected: "Invalid compact result: result: Invalid input: expected object, received array",
    },
    {
      name: "a string instead of an object",
      input: "success",
      expected: "Invalid compact result: result: Invalid input: expected object, received string",
    },
    {
      name: "an empty result object",
      input: {},
      expected:
        'Invalid compact result: version: Invalid input: expected 1; outcome: Invalid option: expected one of "completed"|"blocked"; summary: Invalid input: expected string, received undefined; changes: Invalid input: expected array, received undefined; checks: Invalid input: expected array, received undefined; findings: Invalid input: expected array, received undefined; risks: Invalid input: expected array, received undefined; evidence: Invalid input: expected array, received undefined',
    },
    {
      name: "version zero",
      input: result({ version: 0 as 1 }),
      expected: "Invalid compact result: version: Invalid input: expected 1",
    },
    {
      name: "version two",
      input: result({ version: 2 as 1 }),
      expected: "Invalid compact result: version: Invalid input: expected 1",
    },
    {
      name: "a string version",
      input: { ...result(), version: "1" },
      expected: "Invalid compact result: version: Invalid input: expected 1",
    },
    {
      name: "an unsupported outcome",
      input: { ...result(), outcome: "success" },
      expected:
        'Invalid compact result: outcome: Invalid option: expected one of "completed"|"blocked"',
    },
    {
      name: "a blank summary",
      input: { ...result(), summary: " " },
      expected: "Invalid compact result: summary: Invalid input",
    },
    {
      name: "a null change",
      input: { ...result(), changes: [null] },
      expected: "Invalid compact result: changes.0: Invalid input: expected string, received null",
    },
    {
      name: "an unsupported check result",
      input: { ...result(), checks: [{ command: "test", result: "skipped" }] },
      expected:
        'Invalid compact result: checks.0.result: Invalid option: expected one of "passed"|"failed"|"not_run"',
    },
    {
      name: "null check details",
      input: { ...result(), checks: [{ command: "test", result: "passed", details: null }] },
      expected:
        "Invalid compact result: checks.0.details: Invalid input: expected string, received null",
    },
    {
      name: "an unsupported finding severity",
      input: { ...result(), findings: [{ severity: "warning", message: "Failure" }] },
      expected:
        'Invalid compact result: findings.0.severity: Invalid option: expected one of "important"|"nit"',
    },
    {
      name: "an empty finding message",
      input: { ...result(), findings: [{ severity: "important", message: "" }] },
      expected: "Invalid compact result: findings.0.message: Invalid input",
    },
    {
      name: "a string instead of a risk array",
      input: { ...result(), risks: "No risks" },
      expected: "Invalid compact result: risks: Invalid input: expected array, received string",
    },
    {
      name: "an empty evidence reference",
      input: { ...result(), evidence: [""] },
      expected: "Invalid compact result: evidence.0: Invalid input",
    },
  ])("$name", ({ input, expected }) => {
    expect(parseCompactResult(envelope(input))).toEqual({ error: expected });
  });

  it.each([
    { field: "version", expected: "Invalid compact result: version: Invalid input: expected 1" },
    {
      field: "outcome",
      expected:
        'Invalid compact result: outcome: Invalid option: expected one of "completed"|"blocked"',
    },
    {
      field: "summary",
      expected:
        "Invalid compact result: summary: Invalid input: expected string, received undefined",
    },
    {
      field: "changes",
      expected:
        "Invalid compact result: changes: Invalid input: expected array, received undefined",
    },
    {
      field: "checks",
      expected: "Invalid compact result: checks: Invalid input: expected array, received undefined",
    },
    {
      field: "findings",
      expected:
        "Invalid compact result: findings: Invalid input: expected array, received undefined",
    },
    {
      field: "risks",
      expected: "Invalid compact result: risks: Invalid input: expected array, received undefined",
    },
    {
      field: "evidence",
      expected:
        "Invalid compact result: evidence: Invalid input: expected array, received undefined",
    },
  ])("requires field $field", ({ field, expected }) => {
    const value = { ...result() } as Record<string, unknown>;
    delete value[field];
    expect(parseCompactResult(envelope(value))).toEqual({ error: expected });
  });

  it.each([
    {
      name: "an unknown top-level findings key",
      input: { ...result(), important_findings: ["Lost writes"] },
      expected: 'Invalid compact result: result: Unrecognized key: "important_findings"',
    },
    {
      name: "an unknown check field",
      input: {
        ...result(),
        checks: [{ command: "test", result: "passed", failures: ["Lost writes"] }],
      },
      expected: 'Invalid compact result: checks.0: Unrecognized key: "failures"',
    },
    {
      name: "an unknown finding field",
      input: {
        ...result(),
        findings: [{ severity: "nit", message: "Cleanup", critical: "Lost writes" }],
      },
      expected: 'Invalid compact result: findings.0: Unrecognized key: "critical"',
    },
    {
      name: "an unknown prototype field",
      input: JSON.parse(`{"__proto__":{"hidden":"evidence"},${JSON.stringify(result()).slice(1)}`),
      expected: 'Invalid compact result: result: Unrecognized key: "__proto__"',
    },
  ])("$name", ({ input, expected }) => {
    expect(parseCompactResult(envelope(input))).toEqual({ error: expected });
  });

  it.each([
    {
      name: "a repeated top-level findings key",
      input: `{"findings":[{"severity":"important","message":"Lost writes"}],${JSON.stringify(result()).slice(1)}`,
      expected: "Compact result JSON contains duplicate object keys.",
    },
    {
      name: "a repeated outcome",
      input: JSON.stringify(result()).replace(
        '"outcome":"completed"',
        '"outcome":"blocked","outcome":"completed"',
      ),
      expected: "Compact result JSON contains duplicate object keys.",
    },
    {
      name: "a repeated escaped check result key",
      input: JSON.stringify(result()).replace(
        '"result":"passed"',
        '"result":"failed","resu\\u006ct":"passed"',
      ),
      expected: "Compact result JSON contains duplicate object keys.",
    },
    {
      name: "a repeated finding severity",
      input: JSON.stringify(
        result({ findings: [{ severity: "nit", message: "Cleanup" }] }),
      ).replace('"severity":"nit"', '"severity":"important","severity":"nit"'),
      expected: "Compact result JSON contains duplicate object keys.",
    },
  ])("$name", ({ input, expected }) => {
    expect(parseCompactResult(`\`\`\`crossagents-result\n${input}\n\`\`\``)).toEqual({
      error: expected,
    });
  });

  it("permits repeated keys in distinct objects and punctuation inside text", () => {
    const value = result({
      checks: [
        { command: 'test "{a:[b]}"', result: "passed", details: 'value "result":"failed"' },
        { command: "test-b", result: "passed" },
      ],
    });
    expect(parseCompactResult(envelope(value))).toEqual({ result: value });
  });

  describe("rejects oversized results and retains no partial success", () => {
    it("an oversized evidence payload", () => {
      const output = envelope(
        result({ evidence: Array.from({ length: 10 }, () => "x".repeat(2_000)) }),
      );
      expect(parseCompactResult(output)).toEqual({
        error: "Missing final crossagents-result envelope or envelope exceeds 16000 characters.",
      });
    });

    it("an envelope padded beyond the limit", () => {
      const padded = envelope(result()).replace("\n{", `\n${" ".repeat(16_000)}{`);
      expect(parseCompactResult(padded)).toEqual({
        error: "Missing final crossagents-result envelope or envelope exceeds 16000 characters.",
      });
    });
  });

  describe("accepts the exact envelope limit and rejects the next character", () => {
    const value = result();
    const original = envelope(value);
    const exact = original.replace("\n{", `\n${" ".repeat(16_000 - original.length)}{`);

    it("the exact character limit", () => {
      expect(parseCompactResult(exact)).toEqual({ result: value });
    });

    it("one character beyond the limit", () => {
      expect(parseCompactResult(exact + " ")).toEqual({
        error: "Compact result envelope exceeds 16000 characters.",
      });
    });
  });

  it.each([
    {
      name: "a summary longer than 4000 chars",
      input: result({ summary: "x".repeat(4_001) }),
      expected:
        "Invalid compact result: summary: Too big: expected string to have <=4000 characters",
    },
    {
      name: "a change longer than 2000 chars",
      input: result({ changes: ["x".repeat(2_001)] }),
      expected:
        "Invalid compact result: changes.0: Too big: expected string to have <=2000 characters",
    },
    {
      name: "65 evidence references",
      input: result({ evidence: Array.from({ length: 65 }, () => "tmp/check.txt") }),
      expected: "Invalid compact result: evidence: Too big: expected array to have <=64 items",
    },
    {
      name: "65 findings",
      input: result({
        findings: Array.from({ length: 65 }, (_, index) => ({
          severity: "important",
          message: `Failure ${index}`,
          reference: `src/parser.ts:${index + 1}`,
        })),
      }),
      expected: "Invalid compact result: findings: Too big: expected array to have <=64 items",
    },
  ])("$name", ({ input, expected }) => {
    expect(parseCompactResult(envelope(input))).toEqual({ error: expected });
  });
});

describe("compactResultCanContinue", () => {
  describe("permits completed results with passed checks and only nits", () => {
    it("a completed result with a passed check", () => {
      expect(compactResultCanContinue(result())).toBe(true);
    });

    it("a completed result with only a nit", () => {
      expect(
        compactResultCanContinue(
          result({ checks: [], findings: [{ severity: "nit", message: "Naming cleanup." }] }),
        ),
      ).toBe(true);
    });
  });

  it.each([
    { name: "a blocked result", input: result({ outcome: "blocked" }) },
    {
      name: "an important unresolved finding",
      input: result({ findings: [{ severity: "important", message: "Unresolved write loss." }] }),
    },
    { name: "a failed check", input: result({ checks: [{ command: "test", result: "failed" }] }) },
    {
      name: "an unrun check",
      input: result({
        checks: [{ command: "test", result: "not_run", details: "Unavailable environment." }],
      }),
    },
  ])("$name", ({ input }) => {
    expect(compactResultCanContinue(input)).toBe(false);
  });
});
