import { describe, expect, it } from "vitest";
import { applyClaudeContextSuffix, buildClaudeArgs, claudeEffortAndUltracode } from "./argv";
import { createClaudeAdapter } from "./index";

describe("applyClaudeContextSuffix", () => {
  it.each([
    [true, false],
    [false, false],
    [true, true],
    [false, true],
  ] as const)(
    "uses browser choice %s before the prompt and MCP delimiter (MCP: %s) on launch and resume",
    async (choice, withMcp) => {
      const adapter = createClaudeAdapter();
      const location = { kind: "posix", path: "/tmp/claude-browser" } as const;
      const options = {
        agentSettings: { chromeIntegration: choice },
        ...(withMcp
          ? {
              mcpServers: [
                {
                  id: "fixture",
                  name: "fixture",
                  timeoutMs: 30000,
                  transport: {
                    type: "http" as const,
                    url: "http://127.0.0.1:12345/mcp",
                    headers: {},
                  },
                },
              ],
            }
          : {}),
      };
      const flag = choice ? "--chrome" : "--no-chrome";
      const launch = await adapter.buildLaunchArgv(
        location,
        { model: "sonnet" },
        "Continue",
        undefined,
        options,
      );
      const resume = await adapter.buildResumeArgv(
        location,
        { model: "sonnet" },
        "Continue",
        { providerSessionId: "existing", discoveredAt: "2026-10-14T00:00:00Z" },
        options,
      );
      for (const spec of [launch, resume]) {
        expect(spec.args).toContain(flag);
        expect(spec.args.indexOf(flag)).toBeLessThan(spec.args.indexOf("Continue"));
        const delimiter = spec.args.indexOf("--");
        expect(delimiter >= 0).toBe(withMcp);
        expect(spec.args.indexOf(flag)).toBeLessThan(delimiter < 0 ? spec.args.length : delimiter);
        await spec.cleanup?.();
        expect(spec.args.at(-1)).toBe("Continue");
      }
    },
  );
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
    async (contextSize, tokens) => {
      const adapter = createClaudeAdapter();
      const location = { kind: "posix", path: "/tmp/claude-context" } as const;
      const config = { model: "claude-fable-5-1", contextSize };
      const launch = await adapter.buildLaunchArgv(location, config, "");
      const resume = await adapter.buildResumeArgv(location, config, "", {
        providerSessionId: "existing-session",
        discoveredAt: "2026-10-12T00:00:00Z",
      });
      for (const spec of [launch, resume]) {
        expect(spec.env?.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe(tokens);
        expect(spec.args).not.toContain("--autocompact");
      }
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
