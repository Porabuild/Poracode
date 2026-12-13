import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { McpServer } from "@/shared/contracts";
import type { OscNotification, OscShellEvent } from "@/shared/osc";
import { buildCopilotArgs } from "./argv";
import { copilotDetectionSpec } from "./detection";
import { buildCopilotMcpLaunchConfig } from "./mcp";
import { createCopilotAdapter } from "./index";
import { COPILOT_TERMINAL_STATUS_RULES } from "./terminal";

describe("copilotDetectionSpec", () => {
  it("uses Copilot CLI login for terminal authentication", () => {
    expect(copilotDetectionSpec.loginCommand).toBe("copilot login");
  });
});

function oscNotify(body: string, code: 9 | 99 | 777 = 9): OscNotification {
  return { code, title: "", body, payload: undefined };
}

describe("createCopilotAdapter OSC status", () => {
  const adapter = createCopilotAdapter();

  it("maps iTerm2 OSC 9;4 progress to working and idle", () => {
    expect(adapter.handleOscNotification?.(oscNotify("4;3;0"))).toEqual({
      status: "working",
      attention: "working",
      corroborated: true,
    });
    expect(adapter.handleOscNotification?.(oscNotify("4;1;42"))).toEqual({
      status: "working",
      attention: "working",
      corroborated: true,
    });
    expect(adapter.handleOscNotification?.(oscNotify("4;0;0"))).toEqual({
      status: "idle",
      attention: "none",
      corroborated: true,
    });
  });

  it("ignores non-OSC-9 progress-looking notifications", () => {
    expect(adapter.handleOscNotification?.(oscNotify("4;3;0", 777))).toBeNull();
    expect(adapter.handleOscNotification?.(oscNotify("4;0;0", 99))).toBeNull();
  });

  it("maps shell integration preexec/finished markers as a WSL fallback", () => {
    const preexec: OscShellEvent = { code: 133, kind: "command-pre-exec" };
    const finished: OscShellEvent = { code: 133, kind: "command-finished", exitCode: 0 };

    expect(adapter.handleOscShellEvent?.(preexec)).toEqual({
      status: "working",
      attention: "working",
      corroborated: true,
    });
    expect(adapter.handleOscShellEvent?.(finished)).toEqual({
      status: "idle",
      attention: "none",
      corroborated: true,
    });
  });
});

describe("buildCopilotArgs", () => {
  it("drops a corrupted model value rather than passing TUI glyphs to --model", () => {
    // Self-heal path: if a previous picker-overlay capture wrote junk into the
    // persisted config, the next resume should silently fall back to "auto"
    // instead of erroring on every spawn.
    const args = buildCopilotArgs({ model: "──────────\r\n  ────❯" }, "", "session-1");
    expect(args).not.toContain("--model");
  });

  it("passes a clean model value through to --model on resume", () => {
    const args = buildCopilotArgs({ model: "claude-opus-4.6" }, "", "session-1");
    const idx = args.indexOf("--model");
    expect(idx).toBeGreaterThanOrEqual(0);
    expect(args[idx + 1]).toBe("claude-opus-4.6");
  });
});

describe("Copilot CLI MCP configuration", () => {
  const servers: McpServer[] = [
    {
      id: "stdio-id",
      name: "local-tools",
      description: "",
      enabled: true,
      timeoutMs: 15_000,
      transport: {
        type: "stdio",
        command: "node",
        args: ["server.js"],
        env: { API_TOKEN: "stdio-secret" },
        cwd: "C:\\tools",
      },
    },
    {
      id: "remote-id",
      name: "Vercel",
      description: "",
      enabled: true,
      timeoutMs: 30_000,
      transport: {
        type: "http",
        url: "https://mcp.vercel.com",
        headers: { Authorization: "Bearer remote-secret" },
      },
    },
  ];

  it("uses Copilot's native schema and keeps environment and header values out of JSON", () => {
    const launch = buildCopilotMcpLaunchConfig(servers);
    const serialized = JSON.stringify(launch.config);

    expect(launch.config.mcpServers).toMatchObject({
      "local-tools": {
        type: "stdio",
        command: "node",
        args: ["server.js"],
        tools: ["*"],
        cwd: "C:\\tools",
        timeout: 15_000,
      },
      Vercel: {
        type: "http",
        url: "https://mcp.vercel.com",
        tools: ["*"],
        timeout: 30_000,
      },
    });
    expect(serialized).not.toContain("stdio-secret");
    expect(serialized).not.toContain("remote-secret");
    expect(Object.values(launch.env)).toEqual(
      expect.arrayContaining(["stdio-secret", "Bearer remote-secret"]),
    );
    const local = launch.config.mcpServers["local-tools"];
    const remote = launch.config.mcpServers.Vercel;
    expect(local?.type === "stdio" ? local.env?.API_TOKEN : undefined).toMatch(
      /^\$\{PORACODE_COPILOT_MCP_[A-F0-9]{16}\}$/u,
    );
    expect(remote?.type === "http" ? remote.headers?.Authorization : undefined).toMatch(
      /^\$\{PORACODE_COPILOT_MCP_[A-F0-9]{16}\}$/u,
    );
  });

  it("adds a protected @file to both launch and resume without putting secrets in argv", async () => {
    const adapter = createCopilotAdapter();
    const location = { kind: "windows" as const, path: "C:\\repo" };
    const launch = await adapter.buildLaunchArgv(location, { model: "gpt-5" }, "hello", undefined, {
      resumeThreadId: "launch-session",
      mcpServers: servers,
    });
    const resume = await adapter.buildResumeArgv(
      location,
      { model: "gpt-5" },
      "again",
      { providerSessionId: "resume-session", discoveredAt: new Date().toISOString() },
      { mcpServers: servers },
    );

    for (const spec of [launch, resume]) {
      const flagIndex = spec.args.indexOf("--additional-mcp-config");
      const argument = spec.args[flagIndex + 1];
      expect(flagIndex).toBeGreaterThanOrEqual(0);
      expect(argument).toMatch(/^@/u);
      expect(spec.args.join(" ")).not.toContain("remote-secret");
      expect(readFileSync(argument!.slice(1), "utf8")).toContain('"Vercel"');
      expect(Object.values(spec.env ?? {})).toContain("Bearer remote-secret");
      await spec.cleanup?.();
      expect(existsSync(argument!.slice(1))).toBe(false);
    }
  });
});

describe("createCopilotAdapter", () => {
  it.skipIf(process.platform !== "win32")(
    "skips ACP session setup when resuming an existing TUI session",
    async () => {
      const adapter = createCopilotAdapter();

      await expect(
        adapter.createStructuredSession?.({
          threadId: "thread-1",
          projectLocation: {
            kind: "windows",
            path: "C:\\repo",
          },
          config: {
            model: "gpt-5.4",
            effort: "high",
          },
          sessionRef: {
            providerSessionId: "session-1",
            discoveredAt: new Date().toISOString(),
          },
        }),
      ).resolves.toBeUndefined();
    },
  );

  it("passes plan-mode prompts through unchanged (mode is set via --plan at launch)", () => {
    const adapter = createCopilotAdapter();

    expect(
      adapter.buildDirectInput?.("fix bug", undefined, {
        model: "gpt-5.4",
        mode: "plan",
      }),
    ).toEqual(["fix bug", "@wait:40", "\r"]);
  });

  it("preserves user-typed slash commands verbatim", () => {
    const adapter = createCopilotAdapter();

    expect(
      adapter.buildDirectInput?.("/plan fix bug", undefined, {
        model: "gpt-5.4",
        mode: "plan",
      }),
    ).toEqual(["/plan fix bug", "@wait:40", "\r"]);
  });

  it("detectTerminalStatus returns model and effort", () => {
    const adapter = createCopilotAdapter();
    const text = [
      "● Model changed to: gpt-5.4 (high)",
      "Type @ to mention files, # for issues/PRs, / for commands, or ? for shortcuts",
    ].join("\n");
    const hint = adapter.detectTerminalStatus?.(text);
    expect(hint?.model).toBe("gpt-5.4");
    expect(hint?.effort).toBe("high");
  });

  it("syncConfigFromTerminalState updates model and effort", () => {
    const adapter = createCopilotAdapter();
    const result = adapter.syncConfigFromTerminalState?.({
      config: { model: "gpt-5.4", effort: "high" },
      previousStatus: "idle",
      previousAttention: "none",
      hint: {
        status: "idle",
        attention: "none",
        model: "claude-opus-4.6",
        effort: "medium",
      },
    });
    expect(result).toEqual({
      model: "claude-opus-4.6",
      effort: "medium",
    });
  });

  it("syncConfigFromTerminalState updates approval policy", () => {
    const adapter = createCopilotAdapter();
    const result = adapter.syncConfigFromTerminalState?.({
      config: { model: "gpt-5.4", approvalPolicy: "default" },
      previousStatus: "idle",
      previousAttention: "none",
      hint: {
        status: "idle",
        attention: "none",
        approvalPolicy: "autopilot",
      },
    });
    expect(result?.approvalPolicy).toBe("autopilot");
  });

  it("syncConfigFromTerminalState enters plan mode", () => {
    const adapter = createCopilotAdapter();
    const result = adapter.syncConfigFromTerminalState?.({
      config: { model: "gpt-5.4" },
      previousStatus: "idle",
      previousAttention: "none",
      hint: {
        status: "idle",
        attention: "none",
        planMode: true,
      },
    });
    expect(result?.mode).toBe("plan");
  });

  it("syncConfigFromTerminalState exits plan mode on idle without planMode", () => {
    const adapter = createCopilotAdapter();
    const result = adapter.syncConfigFromTerminalState?.({
      config: { model: "gpt-5.4", mode: "plan" },
      previousStatus: "idle",
      previousAttention: "none",
      hint: {
        status: "idle",
        attention: "none",
      },
    });
    expect(result?.mode).toBeUndefined();
  });

  it("syncConfigFromTerminalState returns undefined when nothing changed", () => {
    const adapter = createCopilotAdapter();
    const result = adapter.syncConfigFromTerminalState?.({
      config: { model: "gpt-5.4", effort: "high" },
      previousStatus: "idle",
      previousAttention: "none",
      hint: {
        status: "idle",
        attention: "none",
      },
    });
    expect(result).toBeUndefined();
  });

  it("syncConfigFromTerminalState updates only effort when model unchanged", () => {
    const adapter = createCopilotAdapter();
    const result = adapter.syncConfigFromTerminalState?.({
      config: { model: "gpt-5.4", effort: "high" },
      previousStatus: "idle",
      previousAttention: "none",
      hint: {
        status: "idle",
        attention: "none",
        effort: "xhigh",
      },
    });
    expect(result).toEqual({
      model: "gpt-5.4",
      effort: "xhigh",
    });
  });
});

describe("COPILOT_TERMINAL_STATUS_RULES", () => {
  it("declares unique compilable rules and wires them onto the adapter", () => {
    const rules = COPILOT_TERMINAL_STATUS_RULES;
    expect(rules.length).toBeGreaterThan(0);
    const ids = rules.map((rule) => rule.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const rule of rules) {
      expect(rule.id.length).toBeGreaterThan(0);
      expect(rule.pattern.length).toBeGreaterThan(0);
      // execd compiles the pattern as Rust regex. JS cannot parse the `(?i)`
      // inline flag, so drop that supported prefix before checking the body.
      expect(() => new RegExp(rule.pattern.replace(/^\(\?i\)/, ""))).not.toThrow();
    }
    expect(createCopilotAdapter().terminalStatusRules).toBe(rules);
  });
});
