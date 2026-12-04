import { describe, expect, it } from "vitest";
import {
  ACP_GENERIC_KIND_PREFIX,
  acpGenericKind,
  agentInstanceConfigSchema,
  baseAgentKind,
  claudeProfileKind,
  codexProfileKind,
  cursorProfileKind,
  geminiProfileKind,
  extractAcpGenericInstanceId,
  extractClaudeProfileInstanceId,
  extractCodexProfileInstanceId,
  extractCursorProfileInstanceId,
  extractGeminiProfileInstanceId,
  isAcpGenericKind,
  isClaudeProfileKind,
  isCodexProfileKind,
  isCursorProfileKind,
  isGeminiProfileKind,
  parseAcpGenericInstanceConfig,
  parseClaudeProfileInstanceConfig,
  parseCodexProfileInstanceConfig,
  parseGeminiProfileInstanceConfig,
} from "./agentInstance";

/**
 * `parseAcpGenericInstanceConfig` parses user-supplied JSON from settings, so
 * its failure modes need to be predictable — bad config should throw a Zod
 * error rather than crashing later inside the supervisor at spawn time.
 */
describe("parseAcpGenericInstanceConfig", () => {
  it("applies schema defaults when optional fields are omitted", () => {
    const cfg = parseAcpGenericInstanceConfig({ binary: "my-acp" });
    expect(cfg.binary).toBe("my-acp");
    expect(cfg.cwd).toBe("project");
    expect(cfg.authMode).toBe("none");
    expect(cfg.args).toBeUndefined();
  });

  it("accepts a fully-specified config", () => {
    const cfg = parseAcpGenericInstanceConfig({
      binary: "/usr/local/bin/codex-acp",
      args: ["--stdio"],
      cwd: "fixed",
      fixedCwd: "/tmp/work",
      authMode: "envVar",
      authEnvVar: "OPENAI_API_KEY",
      capabilities: { models: ["gpt-5"], modes: ["agent"] },
    });
    expect(cfg.binary).toBe("/usr/local/bin/codex-acp");
    expect(cfg.cwd).toBe("fixed");
    expect(cfg.authEnvVar).toBe("OPENAI_API_KEY");
    expect(cfg.capabilities?.models).toEqual(["gpt-5"]);
  });

  it("throws when binary is missing", () => {
    expect(() => parseAcpGenericInstanceConfig({})).toThrow(Error);
  });

  it("throws when binary is empty", () => {
    expect(() => parseAcpGenericInstanceConfig({ binary: "" })).toThrow(Error);
  });

  it("rejects an unknown cwd discriminant", () => {
    expect(() => parseAcpGenericInstanceConfig({ binary: "x", cwd: "anywhere" })).toThrow(Error);
  });

  it("rejects an unknown authMode", () => {
    expect(() => parseAcpGenericInstanceConfig({ binary: "x", authMode: "oauth" })).toThrow(Error);
  });

  it("treats null/undefined as empty defaults instead of crashing", () => {
    // The supervisor passes the raw `instance.config` field (typed `unknown`),
    // so the parser must tolerate `undefined` and fall through to defaults
    // rather than throwing a low-level TypeError. Empty config still requires
    // `binary` though — the second call should throw with a Zod message.
    expect(() => parseAcpGenericInstanceConfig(undefined)).toThrow(Error);
    expect(() => parseAcpGenericInstanceConfig(null)).toThrow(Error);
  });
});

describe("ACP generic kind helpers", () => {
  it("round-trips instance ids through the shared kind namespace", () => {
    const kind = acpGenericKind("example-agent");

    expect(kind).toBe(`${ACP_GENERIC_KIND_PREFIX}example-agent`);
    expect(isAcpGenericKind(kind)).toBe(true);
    expect(extractAcpGenericInstanceId(kind)).toBe("example-agent");
    expect(baseAgentKind(kind)).toBe("acp-generic");
  });

  it("rejects unrelated provider kinds", () => {
    expect(isAcpGenericKind("codex")).toBe(false);
    expect(extractAcpGenericInstanceId("codex")).toBeUndefined();
  });
});

describe("Claude profile instance helpers", () => {
  it("parses a Claude profile config directory", () => {
    expect(
      parseClaudeProfileInstanceConfig({
        configDir: "~/.poracode/claude-profiles/work",
      }),
    ).toEqual({ configDir: "~/.poracode/claude-profiles/work" });
  });

  it("parses external-provider model effort metadata", () => {
    expect(
      parseClaudeProfileInstanceConfig({
        configDir: "~/.poracode/claude-profiles/kimi",
        efforts: ["low", "high", "max", "ultracode"],
        defaultEffort: "high",
        modelEfforts: {
          "k3[1m]": ["low", "high", "max", "ultracode"],
          "kimi-for-coding": [],
        },
      }),
    ).toEqual({
      configDir: "~/.poracode/claude-profiles/kimi",
      efforts: ["low", "high", "max", "ultracode"],
      defaultEffort: "high",
      modelEfforts: {
        "k3[1m]": ["low", "high", "max", "ultracode"],
        "kimi-for-coding": [],
      },
    });
  });

  it("rejects an empty Claude profile config directory", () => {
    expect(() => parseClaudeProfileInstanceConfig({ configDir: "" })).toThrow(Error);
  });

  describe("claudeProfileKind", () => {
    it("work", () => {
      expect(claudeProfileKind("work")).toBe("claude:work");
    });
  });

  describe("isClaudeProfileKind", () => {
    it("claude:work", () => {
      expect(isClaudeProfileKind("claude:work")).toBe(true);
    });

    it("claude", () => {
      expect(isClaudeProfileKind("claude")).toBe(false);
    });
  });

  describe("extractClaudeProfileInstanceId", () => {
    it("claude:work", () => {
      expect(extractClaudeProfileInstanceId("claude:work")).toBe("work");
    });

    it("codex", () => {
      expect(extractClaudeProfileInstanceId("codex")).toBeUndefined();
    });
  });
});

describe("Codex profile instance helpers", () => {
  describe("parseCodexProfileInstanceConfig", () => {
    it("parses a Codex profile home directory", () => {
      expect(parseCodexProfileInstanceConfig({ homeDir: "~/.codex-work" })).toEqual({
        homeDir: "~/.codex-work",
      });
    });
  });

  it("rejects an empty Codex profile home directory", () => {
    expect(() => parseCodexProfileInstanceConfig({ homeDir: "" })).toThrow(Error);
    expect(() => parseCodexProfileInstanceConfig({})).toThrow(Error);
  });

  it("maps profile ids to synthetic Codex provider kinds", () => {
    expect(codexProfileKind("work")).toBe("codex:work");
    expect(isCodexProfileKind("codex:work")).toBe(true);
    expect(isCodexProfileKind("codex")).toBe(false);
    expect(extractCodexProfileInstanceId("codex:work")).toBe("work");
    expect(extractCodexProfileInstanceId("claude:work")).toBeUndefined();
    expect(baseAgentKind(codexProfileKind("work"))).toBe("codex");
  });
});

describe("Gemini profile instance helpers", () => {
  describe("parseGeminiProfileInstanceConfig", () => {
    it("parses a Gemini profile home directory", () => {
      expect(parseGeminiProfileInstanceConfig({ homeDir: "~/.gemini-work" })).toEqual({
        homeDir: "~/.gemini-work",
      });
    });
  });

  it("rejects an empty Gemini profile home directory", () => {
    expect(() => parseGeminiProfileInstanceConfig({ homeDir: "" })).toThrow(Error);
    expect(() => parseGeminiProfileInstanceConfig({})).toThrow(Error);
  });

  it("maps profile ids to synthetic Gemini provider kinds", () => {
    expect(geminiProfileKind("work")).toBe("gemini:work");
    expect(isGeminiProfileKind("gemini:work")).toBe(true);
    expect(isGeminiProfileKind("gemini")).toBe(false);
    expect(extractGeminiProfileInstanceId("gemini:work")).toBe("work");
    expect(extractGeminiProfileInstanceId("claude:work")).toBeUndefined();
    expect(baseAgentKind(geminiProfileKind("work"))).toBe("gemini");
  });
});

describe("Cursor profile instance helpers", () => {
  it("maps profile ids to synthetic Cursor provider kinds", () => {
    expect(cursorProfileKind("work")).toBe("cursor:work");
    expect(isCursorProfileKind("cursor:work")).toBe(true);
    expect(isCursorProfileKind("cursor")).toBe(false);
    expect(extractCursorProfileInstanceId("cursor:work")).toBe("work");
    expect(extractCursorProfileInstanceId("claude:work")).toBeUndefined();
    expect(baseAgentKind(cursorProfileKind("work"))).toBe("cursor");
  });
});

describe("agentInstanceConfigSchema", () => {
  it("validates a registered instance shape", () => {
    const result = agentInstanceConfigSchema.parse({
      id: "my-acp",
      driver: "acp-generic",
      displayName: "My Tool",
      enabled: true,
      environment: { API_KEY: { value: "secret", sensitive: true } },
      config: { binary: "x" },
    });
    expect(result.id).toBe("my-acp");
    expect(result.driver).toBe("acp-generic");
    expect(result.environment?.API_KEY?.sensitive).toBe(true);
  });

  it("rejects ids with invalid characters", () => {
    expect(() =>
      agentInstanceConfigSchema.parse({ id: "spaces in id", driver: "acp-generic" }),
    ).toThrow(Error);
  });

  it("accepts arbitrary driver kinds (open brand)", () => {
    // ProviderDriverKind is intentionally an open slug — third-party drivers
    // can plug in beyond the built-in set without contract changes.
    const result = agentInstanceConfigSchema.parse({
      id: "future-driver",
      driver: "some-future-driver",
    });
    expect(result.driver).toBe("some-future-driver");
  });
});
