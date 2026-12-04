import { describe, expect, it } from "vitest";
import {
  claudeDefaultHiddenModels,
  formatClaudeModelLabel,
  isClaudeAutoCapable,
  isLegacyClaudeModel,
  parseClaudeModel,
  sortClaudeModels,
  CLAUDE_FABLE_51_MODEL_ID,
  CLAUDE_FABLE_5_MODEL_ID,
  CLAUDE_OPUS_5_MODEL_ID,
  CLAUDE_OPUS_48_MODEL_ID,
  CLAUDE_OPUS_47_MODEL_ID,
  CLAUDE_OPUS_46_MODEL_ID,
  CLAUDE_SONNET_5_MODEL_ID,
  CLAUDE_HAIKU_MODEL_ID,
} from "./claudeModels";

describe("parseClaudeModel", () => {
  it("a dotted Fable 5.1 id", () => {
    expect(parseClaudeModel("claude-fable-5-1")).toEqual({
      family: "fable",
      version: 5.1,
      major: 5,
      minor: 1,
    });
  });

  it("a dotted Fable 5.2 id", () => {
    expect(parseClaudeModel("claude-fable-5-2")).toEqual({
      family: "fable",
      version: 5.2,
      major: 5,
      minor: 2,
    });
  });

  it("a major-only Fable 5 id", () => {
    expect(parseClaudeModel("claude-fable-5")).toEqual({
      family: "fable",
      version: 5.0,
      major: 5,
      minor: 0,
    });
  });

  it("a display-name Fable 5.1 label", () => {
    expect(parseClaudeModel("Fable 5.1")).toEqual({
      family: "fable",
      version: 5.1,
      major: 5,
      minor: 1,
    });
  });

  it("a major-only Opus 5 id", () => {
    expect(parseClaudeModel("claude-opus-5")).toEqual({
      family: "opus",
      version: 5.0,
      major: 5,
      minor: 0,
    });
  });

  it("a dotted Opus 5.1 id", () => {
    expect(parseClaudeModel("claude-opus-5-1")).toEqual({
      family: "opus",
      version: 5.1,
      major: 5,
      minor: 1,
    });
  });

  it("a dotted Opus 4.8 id", () => {
    expect(parseClaudeModel("claude-opus-4-8")).toEqual({
      family: "opus",
      version: 4.8,
      major: 4,
      minor: 8,
    });
  });

  it("a dotted Opus 4.6 id", () => {
    expect(parseClaudeModel("claude-opus-4-6")).toEqual({
      family: "opus",
      version: 4.6,
      major: 4,
      minor: 6,
    });
  });

  it("a dotted Sonnet 5 id", () => {
    expect(parseClaudeModel("claude-sonnet-5")).toEqual({
      family: "sonnet",
      version: 5.0,
      major: 5,
      minor: 0,
    });
  });

  it("a bare sonnet family name", () => {
    expect(parseClaudeModel("sonnet")).toEqual({
      family: "sonnet",
      version: 0,
      major: 0,
      minor: 0,
    });
  });

  it("a bare haiku family name", () => {
    expect(parseClaudeModel("haiku")).toEqual({
      family: "haiku",
      version: 0,
      major: 0,
      minor: 0,
    });
  });
});

describe("formatClaudeModelLabel", () => {
  it("a Fable 5.1 id", () => {
    expect(formatClaudeModelLabel("claude-fable-5-1")).toBe("Fable 5.1");
  });

  it("a Fable 5.2 id", () => {
    expect(formatClaudeModelLabel("claude-fable-5-2")).toBe("Fable 5.2");
  });

  it("an Opus 5.1 id", () => {
    expect(formatClaudeModelLabel("claude-opus-5-1")).toBe("Opus 5.1");
  });

  it("an Opus 5.1 id with a custom label", () => {
    expect(formatClaudeModelLabel("claude-opus-5-1", "Claude Opus 5.1 (Thinking)")).toBe(
      "Opus 5.1",
    );
  });

  it("a Sonnet 5.1 id", () => {
    expect(formatClaudeModelLabel("claude-sonnet-5-1")).toBe("Sonnet 5.1");
  });
});

describe("isClaudeAutoCapable", () => {
  it("the default model (no argument)", () => {
    expect(isClaudeAutoCapable()).toBe(true);
  });

  it("a dotted Fable 5.1 id", () => {
    expect(isClaudeAutoCapable("claude-fable-5-1")).toBe(true);
  });

  it("a dotted Fable 5.2 id", () => {
    expect(isClaudeAutoCapable("claude-fable-5-2")).toBe(true);
  });

  it("a major-only Fable 5 id", () => {
    expect(isClaudeAutoCapable("claude-fable-5")).toBe(true);
  });

  it("a major-only Opus 5 id", () => {
    expect(isClaudeAutoCapable("claude-opus-5")).toBe(true);
  });

  it("a dotted Opus 5.1 id", () => {
    expect(isClaudeAutoCapable("claude-opus-5-1")).toBe(true);
  });

  it("a dotted Opus 4.8 id", () => {
    expect(isClaudeAutoCapable("claude-opus-4-8")).toBe(true);
  });

  it("a dotted Opus 4.7 id", () => {
    expect(isClaudeAutoCapable("claude-opus-4-7")).toBe(true);
  });

  it("a dotted Opus 4.6 id at the capability boundary", () => {
    expect(isClaudeAutoCapable("claude-opus-4-6")).toBe(true);
  });

  it("a major-only Sonnet 5 id", () => {
    expect(isClaudeAutoCapable("claude-sonnet-5")).toBe(true);
  });

  it("a bare sonnet family name", () => {
    expect(isClaudeAutoCapable("sonnet")).toBe(true);
  });

  it("a bare haiku family name", () => {
    expect(isClaudeAutoCapable("haiku")).toBe(false);
  });

  it("a legacy dated Haiku id", () => {
    expect(isClaudeAutoCapable("claude-3-5-haiku-20241022")).toBe(false);
  });
});

describe("isLegacyClaudeModel & claudeDefaultHiddenModels", () => {
  it("marks older versions as legacy", () => {
    expect(isLegacyClaudeModel({ id: CLAUDE_FABLE_51_MODEL_ID, label: "Fable 5.1" })).toBe(false);
    expect(isLegacyClaudeModel({ id: CLAUDE_FABLE_5_MODEL_ID, label: "Fable 5" })).toBe(true);
    expect(isLegacyClaudeModel({ id: CLAUDE_OPUS_5_MODEL_ID, label: "Opus 5" })).toBe(false);
    expect(isLegacyClaudeModel({ id: CLAUDE_OPUS_48_MODEL_ID, label: "Opus 4.8" })).toBe(true);
    expect(isLegacyClaudeModel({ id: CLAUDE_OPUS_47_MODEL_ID, label: "Opus 4.7" })).toBe(true);
    expect(isLegacyClaudeModel({ id: CLAUDE_OPUS_46_MODEL_ID, label: "Opus 4.6" })).toBe(true);
    expect(isLegacyClaudeModel({ id: CLAUDE_SONNET_5_MODEL_ID, label: "Sonnet 5" })).toBe(false);
    expect(isLegacyClaudeModel({ id: CLAUDE_HAIKU_MODEL_ID, label: "Haiku" })).toBe(false);
  });

  it("filters built-in models to hide legacy versions by default", () => {
    const models = [
      { id: CLAUDE_FABLE_51_MODEL_ID, label: "Fable 5.1" },
      { id: CLAUDE_FABLE_5_MODEL_ID, label: "Fable 5" },
      { id: CLAUDE_OPUS_5_MODEL_ID, label: "Opus 5" },
      { id: CLAUDE_OPUS_48_MODEL_ID, label: "Opus 4.8" },
      { id: CLAUDE_OPUS_47_MODEL_ID, label: "Opus 4.7" },
      { id: CLAUDE_OPUS_46_MODEL_ID, label: "Opus 4.6" },
      { id: CLAUDE_SONNET_5_MODEL_ID, label: "Sonnet 5" },
      { id: CLAUDE_HAIKU_MODEL_ID, label: "Haiku" },
    ];
    expect(claudeDefaultHiddenModels(models)).toEqual([
      CLAUDE_FABLE_5_MODEL_ID,
      CLAUDE_OPUS_48_MODEL_ID,
      CLAUDE_OPUS_47_MODEL_ID,
      CLAUDE_OPUS_46_MODEL_ID,
    ]);
  });
});

describe("sortClaudeModels", () => {
  it("sorts models by family and descending version", () => {
    const input = [
      { id: "claude-opus-5", label: "Opus 5" },
      { id: "claude-fable-5", label: "Fable 5" },
      { id: "claude-fable-5-1", label: "Fable 5.1" },
      { id: "claude-opus-4-8", label: "Opus 4.8" },
      { id: "claude-opus-4-6", label: "Opus 4.6" },
      { id: "claude-sonnet-5", label: "Sonnet 5" },
      { id: "haiku", label: "Haiku" },
    ];

    const sorted = sortClaudeModels(input);
    expect(sorted.map((m) => m.id)).toEqual([
      "claude-fable-5-1",
      "claude-fable-5",
      "claude-opus-5",
      "claude-opus-4-8",
      "claude-opus-4-6",
      "claude-sonnet-5",
      "haiku",
    ]);
  });

  it("places new Fable 5.2 at the very top and Opus 5.1 before Opus 5", () => {
    const input = [
      { id: "claude-opus-5", label: "Opus 5" },
      { id: "claude-fable-5", label: "Fable 5" },
      { id: "claude-fable-5-1", label: "Fable 5.1" },
      { id: "claude-fable-5-2", label: "Fable 5.2" },
      { id: "claude-opus-5-1", label: "Opus 5.1" },
      { id: "claude-sonnet-5", label: "Sonnet 5" },
      { id: "haiku", label: "Haiku" },
    ];

    const sorted = sortClaudeModels(input);
    expect(sorted.map((m) => m.id)).toEqual([
      "claude-fable-5-2",
      "claude-fable-5-1",
      "claude-fable-5",
      "claude-opus-5-1",
      "claude-opus-5",
      "claude-sonnet-5",
      "haiku",
    ]);
  });
});
