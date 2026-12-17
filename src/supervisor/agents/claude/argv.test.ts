import { describe, expect, it } from "vitest";
import { applyClaudeContextSuffix, buildClaudeArgs, claudeEffortAndUltracode } from "./argv";
import { claudeContextWindowEnv } from "./contextWindow";

describe("applyClaudeContextSuffix", () => {
  it('applyClaudeContextSuffix maps "claude-opus-5", "1m"', () => {
    expect(applyClaudeContextSuffix("claude-opus-5", "1m")).toBe("claude-opus-5[1m]");
  });

  it('applyClaudeContextSuffix maps "claude-opus-4-8", "1m"', () => {
    expect(applyClaudeContextSuffix("claude-opus-4-8", "1m")).toBe("claude-opus-4-8[1m]");
  });

  it('applyClaudeContextSuffix maps "claude-opus-4-8", "200k"', () => {
    expect(applyClaudeContextSuffix("claude-opus-4-8", "200k")).toBe("claude-opus-4-8");
  });

  it('applyClaudeContextSuffix maps "claude-opus-4-8"', () => {
    expect(applyClaudeContextSuffix("claude-opus-4-8")).toBe("claude-opus-4-8");
  });

  describe("strips a stale suffix on built-in models so the chosen contextSize wins", () => {
    it("string (19 chars), string (4 chars)", () => {
      expect(applyClaudeContextSuffix("claude-opus-4-8[1m]", "200k")).toBe("claude-opus-4-8");
    });

    it("string (19 chars), string (2 chars)", () => {
      expect(applyClaudeContextSuffix("claude-opus-4-8[1m]", "1m")).toBe("claude-opus-4-8[1m]");
    });
  });

  it('applyClaudeContextSuffix maps "glm-5.2[1m]", "200k"', () => {
    // z.ai's real model name carries the [1m] suffix (1M context). Stripping it
    // would send "glm-5.2", which z.ai does not resolve — so it must round-trip.
    expect(applyClaudeContextSuffix("glm-5.2[1m]", "200k")).toBe("glm-5.2[1m]");
  });

  it('applyClaudeContextSuffix maps "glm-5.2[1m]", "1m"', () => {
    expect(applyClaudeContextSuffix("glm-5.2[1m]", "1m")).toBe("glm-5.2[1m]");
  });

  it('applyClaudeContextSuffix maps "glm-5.2[1m]"', () => {
    expect(applyClaudeContextSuffix("glm-5.2[1m]")).toBe("glm-5.2[1m]");
  });

  it('applyClaudeContextSuffix maps "glm-4.5-air", "200k"', () => {
    expect(applyClaudeContextSuffix("glm-4.5-air", "200k")).toBe("glm-4.5-air");
  });

  it('applyClaudeContextSuffix maps "glm-5.2[1m]", "400k"', () => {
    expect(applyClaudeContextSuffix("glm-5.2[1m]", "400k")).toBe("glm-5.2[1m]");
  });

  it("sends only real effort levels, running a pre-toggle ultracode config at xHigh", () => {
    expect(buildClaudeArgs({ model: "opus", effort: "ultracode" }, "")).toEqual(
      expect.arrayContaining(["--effort", "xHigh"]),
    );
    const workflows = buildClaudeArgs({ model: "opus", effort: "low", workflows: true }, "");
    expect(workflows).toEqual(expect.arrayContaining(["--effort", "low"]));
    expect(workflows).not.toContain("ultracode");
  });

  describe("claudeEffortAndUltracode", () => {
    describe("keeps an explicit workflows off on a pre-toggle ultracode config", () => {
      it("workflows false", () => {
        expect(claudeEffortAndUltracode({ effort: "ultracode", workflows: false })).toEqual({
          effort: "xHigh",
          ultracode: false,
        });
      });

      it("without workflows", () => {
        expect(claudeEffortAndUltracode({ effort: "ultracode" })).toEqual({
          effort: "xHigh",
          ultracode: true,
        });
      });
    });
  });

  it("keeps the extended model variant for a 400k working window", () => {
    for (const model of ["claude-opus-4-6", "claude-fable-5-1", "claude-fable-5-2"]) {
      expect(applyClaudeContextSuffix(model, "400k")).toBe(`${model}[1m]`);
      const args = buildClaudeArgs({ model, contextSize: "400k" }, "Continue");
      expect(args.slice(0, 2)).toEqual(["--model", `${model}[1m]`]);
      expect(args).not.toContain("--autocompact");
      expect(args.at(-1)).toBe("Continue");
    }
  });

  it.each([
    ["200k", "200000"],
    ["400k", "400000"],
    ["1m", "1000000"],
  ])(
    "sets the %s working window even for a model with a native 1M window",
    (contextSize, tokens) => {
      const env = claudeContextWindowEnv(contextSize);
      const args = buildClaudeArgs({ model: "claude-fable-5-1", contextSize }, "");
      expect(env?.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe(tokens);
      expect(args).not.toContain("--autocompact");
    },
  );

  it("falls back from auto to bypassPermissions when launching non-Auto-capable models like Haiku", () => {
    expect(buildClaudeArgs({ model: "claude-fable-5-1" }, "Go")).toEqual(
      expect.arrayContaining(["--permission-mode", "auto"]),
    );
    expect(buildClaudeArgs({ model: "haiku" }, "Go")).toEqual(
      expect.arrayContaining(["--permission-mode", "bypassPermissions"]),
    );
    expect(buildClaudeArgs({ model: "haiku", approvalPolicy: "auto" }, "Go")).toEqual(
      expect.arrayContaining(["--permission-mode", "bypassPermissions"]),
    );
    expect(buildClaudeArgs({ model: "haiku", approvalPolicy: "default" }, "Go")).toEqual(
      expect.arrayContaining(["--permission-mode", "default"]),
    );
  });
});
