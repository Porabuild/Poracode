// @vitest-environment node

import { describe, expect, it } from "vitest";
import {
  appendOllamaPullOutput,
  buildOllamaModelPullScript,
  isValidOllamaLibraryTag,
  normalizeOllamaLibraryTag,
  ollamaPullPercent,
} from "./ollamaModelPullText";

const retainedOutputCap = "x".repeat(4096);
const overflowingOutput = `${"p".repeat(904)}${retainedOutputCap}`;
const exactOutputCap = "y".repeat(4096);
const belowOutputCap = "z".repeat(4095);

describe("normalizeOllamaLibraryTag", () => {
  it.each([
    { label: "keeps a valid tag unchanged", value: "llama3.2:3b", outcome: "llama3.2:3b" },
    { label: "normalizes whitespace-only to empty", value: " \t ", outcome: "" },
    {
      label: "trims surrounding spaces and tabs",
      value: "\t qwen3-coder:30b  ",
      outcome: "qwen3-coder:30b",
    },
  ] as const)("$label", ({ value, outcome }) => {
    expect(normalizeOllamaLibraryTag(value)).toBe(outcome);
  });
});

describe("isValidOllamaLibraryTag", () => {
  it.each([
    { label: "model tag", tag: "llama3.2:3b", outcome: true },
    { label: "coder model tag", tag: "qwen3-coder:30b", outcome: true },
    { label: "library path", tag: "library/llama3.2:latest", outcome: true },
    { label: "registry path", tag: "registry.example.com/ns/model:tag-1", outcome: true },
  ] as const)("accepts bounded library tag $label", ({ tag, outcome }) => {
    expect(isValidOllamaLibraryTag(tag)).toBe(outcome);
  });

  it.each([
    { label: "empty", tag: "", outcome: false },
    { label: "kimi cloud tag", tag: "kimi:cloud", outcome: false },
    { label: "hyphen cloud suffix", tag: "model-cloud", outcome: false },
    { label: "colon cloud suffix", tag: "model:cloud", outcome: false },
    { label: "semicolon injection", tag: "model;rm -rf /", outcome: false },
    { label: "spaced arguments", tag: "model --help", outcome: false },
    { label: "command substitution", tag: "model$(id)", outcome: false },
    { label: "uppercase model", tag: "Model", outcome: false },
    { label: "leading dash", tag: "-bad", outcome: false },
    { label: "line break", tag: "model\nnext", outcome: false },
    { label: "exceeds 200 chars", tag: `m${"e".repeat(220)}`, outcome: false },
  ] as const)("rejects unsafe or cloud tag $label", ({ tag, outcome }) => {
    expect(isValidOllamaLibraryTag(tag)).toBe(outcome);
  });

  it.each([
    {
      label: "accepts a 199 character base",
      tag: `m${"e".repeat(198)}`,
      outcome: true,
    },
    {
      label: "accepts a 200 character base",
      tag: `m${"e".repeat(199)}`,
      outcome: true,
    },
    {
      label: "rejects a 201 character base",
      tag: `m${"e".repeat(200)}`,
      outcome: false,
    },
    {
      label: "trims before the length limit",
      tag: `\t m${"e".repeat(199)}  `,
      outcome: true,
    },
    {
      label: "accepts a 127 character tag suffix",
      tag: `m:t${"x".repeat(126)}`,
      outcome: true,
    },
    {
      label: "accepts a 128 character tag suffix",
      tag: `m:t${"x".repeat(127)}`,
      outcome: true,
    },
    {
      label: "rejects a 129 character tag suffix",
      tag: `m:t${"x".repeat(128)}`,
      outcome: false,
    },
    { label: "rejects a non-ASCII component", tag: "mødel", outcome: false },
  ] as const)("$label", ({ tag, outcome }) => {
    expect(isValidOllamaLibraryTag(tag)).toBe(outcome);
  });
});

describe("buildOllamaModelPullScript", () => {
  it.each([
    {
      label: "posix",
      tag: "qwen3-coder:30b",
      locationKind: "posix",
      outcome: `printf '%s\\n' 'PORACODE_OLLAMA_PULL_'BEGIN
OLLAMA_HOST='127.0.0.1:11434' ollama pull 'qwen3-coder:30b'`,
    },
    {
      label: "windows",
      tag: "llama3.2:3b",
      locationKind: "windows",
      outcome: `Write-Host ('PORACODE_OLLAMA_PULL_' + 'BEGIN')
$env:OLLAMA_HOST = '127.0.0.1:11434'
ollama pull 'llama3.2:3b'`,
    },
  ] as const)("builds the exact $label pull script", ({ tag, locationKind, outcome }) => {
    expect(buildOllamaModelPullScript(tag, locationKind)).toBe(outcome);
  });
});

describe("appendOllamaPullOutput", () => {
  it.each([
    {
      label: "appends manifest chunk unchanged",
      current: "",
      chunk: "pulling manifest\n",
      outcome: "pulling manifest\n",
    },
    {
      label: "preserves percent chunk boundary",
      current: "pulling manifest\n",
      chunk: "50%",
      outcome: "pulling manifest\n50%",
    },
    {
      label: "normalizes initial carriage return",
      current: "",
      chunk: "pulling digest\r",
      outcome: "pulling digest\n",
    },
    {
      label: "appends percent after carriage return",
      current: "pulling digest\n",
      chunk: "42%",
      outcome: "pulling digest\n42%",
    },
    {
      label: "keeps empty input empty",
      current: "",
      chunk: "",
      outcome: "",
    },
    {
      label: "normalizes a CRLF line separator",
      current: "",
      chunk: "pulling digest\r\n",
      outcome: "pulling digest\n",
    },
    {
      label: "keeps exactly 4096 output characters",
      current: "",
      chunk: exactOutputCap,
      outcome: exactOutputCap,
    },
    {
      label: "keeps 4095 characters below the cap",
      current: "",
      chunk: belowOutputCap,
      outcome: belowOutputCap,
    },
    {
      label: "keeps last 4096 output characters",
      current: "",
      chunk: overflowingOutput,
      outcome: retainedOutputCap,
    },
  ] as const)("$label", ({ current, chunk, outcome }) => {
    expect(appendOllamaPullOutput(current, chunk)).toBe(outcome);
  });
});

describe("ollamaPullPercent", () => {
  it.each([
    {
      label: "reads final percent after manifest",
      output: "pulling manifest\n50%",
      outcome: 50,
    },
    {
      label: "reads final percent after CR progress",
      output: "pulling digest\n42%",
      outcome: 42,
    },
    {
      label: "returns last of two valid percentages",
      output: "42% 50%",
      outcome: 50,
    },
    {
      label: "returns undefined without a percent",
      output: "",
      outcome: undefined,
    },
    {
      label: "reads zero percent",
      output: "0%",
      outcome: 0,
    },
    {
      label: "reads ninety-nine percent",
      output: "99%",
      outcome: 99,
    },
    {
      label: "reads one hundred percent",
      output: "100%",
      outcome: 100,
    },
    {
      label: "keeps valid 50 before invalid 101",
      output: "50% 101%",
      outcome: 50,
    },
    {
      label: "rejects embedded percentages",
      output: "abc50% 25%done",
      outcome: undefined,
    },
    {
      label: "rejects a four-digit percentage",
      output: "0100%",
      outcome: undefined,
    },
  ] as const)("$label", ({ output, outcome }) => {
    expect(ollamaPullPercent(output)).toBe(outcome);
  });
});
