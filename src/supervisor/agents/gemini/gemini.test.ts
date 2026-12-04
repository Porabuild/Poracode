import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { ProjectLocation, ThreadConfig } from "@/shared/contracts";
import type { OscTitle } from "@/shared/osc";
import { createGeminiAdapter } from ".";
import { UnsupportedOneShotControlError } from "../base";
import { waitForGeminiResumeArtifact } from "./session";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

describe("createGeminiAdapter handleOscNotification", () => {
  const adapter = createGeminiAdapter();

  it("maps iTerm2 OSC 9;4 progress to working and idle", () => {
    expect(
      adapter.handleOscNotification?.({ code: 9, title: "", body: "4;3;0", payload: undefined }),
    ).toEqual({
      status: "working",
      attention: "working",
      corroborated: true,
    });
    expect(
      adapter.handleOscNotification?.({ code: 9, title: "", body: "4;0;0", payload: undefined }),
    ).toEqual({
      status: "idle",
      attention: "none",
      corroborated: true,
    });
  });
});

describe("createGeminiAdapter handleOscTitle", () => {
  const adapter = createGeminiAdapter();
  const oscTitle = (text: string, code: 0 | 1 | 2 = 0): OscTitle => ({ code, text });

  it("does not parse stripped TUI text for status", () => {
    expect(adapter.detectTerminalStatus).toBeUndefined();
  });

  it("maps Gemini title-bar status to Poracode status", () => {
    expect(adapter.handleOscTitle?.(oscTitle("✦  Working… (poracode)"))).toEqual({
      status: "working",
      attention: "working",
      corroborated: true,
    });
    expect(adapter.handleOscTitle?.(oscTitle("◇  Ready (poracode)"))).toEqual({
      status: "idle",
      attention: "none",
      corroborated: true,
    });
    expect(adapter.handleOscTitle?.(oscTitle("✋  Action Required (poracode)"))).toEqual({
      status: "needs_reply",
      attention: "needs_reply",
      corroborated: true,
    });
  });
});

describe("createGeminiAdapter buildLaunchArgv", () => {
  const project: ProjectLocation = {
    kind: "windows",
    path: "C:\\demo",
  };
  const config: ThreadConfig = { model: "gemini-2.5-pro" };

  it("assigns a stable session UUID at launch and returns it as sessionRef", async () => {
    const adapter = createGeminiAdapter();
    const argv = await adapter.buildLaunchArgv(project, config, "hi");

    if (argv === undefined) throw new Error("expected argv");
    expect(argv.binary).toBe("gemini");

    const sessionIdx = argv.args.indexOf("--session-id");
    expect(sessionIdx).toBeGreaterThanOrEqual(0);
    const uuid = argv.args[sessionIdx + 1]!;
    expect(uuid).toMatch(UUID_RE);

    expect(argv.sessionRef?.providerSessionId).toBe(uuid);
  });

  it("uses --resume (not --session-id) on resume", async () => {
    const adapter = createGeminiAdapter();
    const argv = await adapter.buildResumeArgv(project, config, "hi", {
      providerSessionId: "11111111-1111-4111-8111-111111111111",
      discoveredAt: "2026-05-15T00:00:00.000Z",
    });

    if (argv === undefined) throw new Error("expected argv");
    expect(argv.args).toContain("--resume");
    expect(argv.args).toContain("11111111-1111-4111-8111-111111111111");
    expect(argv.args).not.toContain("--session-id");
  });

  it("carries custom MCP settings without depending on hook-plugin launch extras", async () => {
    const baseDir = mkdtempSync(join(tmpdir(), "poracode-gemini-mcp-"));
    const previousDataDir = process.env.PORACODE_DATA_DIR;
    process.env.PORACODE_DATA_DIR = baseDir;
    try {
      const adapter = createGeminiAdapter();
      const argv = await adapter.buildLaunchArgv(project, config, "hi", undefined, {
        mcpServers: [
          {
            id: "memory-id",
            name: "memory",
            timeoutMs: 30_000,
            transport: { type: "stdio", command: "memory-server", args: [], env: {} },
          },
        ],
      });
      const settingsPath = argv.env?.GEMINI_CLI_SYSTEM_SETTINGS_PATH;

      expect(settingsPath).toMatch(/\.poracode-thread-[0-9a-f-]+\.json$/u);
      expect(settingsPath).toContain(join(baseDir, "agent-plugins", "gemini"));
      expect(JSON.parse(readFileSync(settingsPath!, "utf8"))).toMatchObject({
        mcpServers: { memory: { command: "memory-server", timeout: 30_000 } },
      });
      await argv.cleanup?.();
      expect(existsSync(settingsPath!)).toBe(false);
    } finally {
      if (previousDataDir === undefined) delete process.env.PORACODE_DATA_DIR;
      else process.env.PORACODE_DATA_DIR = previousDataDir;
      rmSync(baseDir, { recursive: true, force: true });
    }
  });
});

describe("createGeminiAdapter ACP env configuration", () => {
  it("sets GEMINI_PTY_INFO=child_process on POSIX and Windows ACP auth commands", async () => {
    const adapter = createGeminiAdapter();
    const posixCmd = await adapter.buildAcpAuthCommand?.({ envKind: "posix" });
    const winCmd = await adapter.buildAcpAuthCommand?.({ envKind: "windows" });

    expect(posixCmd?.args.join(" ")).toContain("--acp");
    expect(posixCmd?.args.join(" ")).toContain("--skip-trust");
    expect(posixCmd?.env).toMatchObject({ GEMINI_PTY_INFO: "child_process" });
    expect(winCmd?.env).toMatchObject({ GEMINI_PTY_INFO: "child_process" });
  });
});

describe("waitForGeminiResumeArtifact", () => {
  it("finds both .json and v0.68.0 .jsonl session artifacts under GEMINI_CLI_HOME and short-ID project dirs", async () => {
    const homeDir = mkdtempSync(join(tmpdir(), "poracode-gemini-resume-"));
    try {
      const chatsDir = join(homeDir, ".gemini", "tmp", "short123", "chats");
      mkdirSync(chatsDir, { recursive: true });
      writeFileSync(join(chatsDir, "session-2026-05-01-deadbeef.jsonl"), '{"id":"1"}\n', "utf8");

      await expect(
        waitForGeminiResumeArtifact("deadbeef-1111-2222-3333-444444444444", {
          projectLocation: { kind: "posix", path: homeDir },
          env: { GEMINI_CLI_HOME: homeDir },
          timeoutMs: 100,
          pollIntervalMs: 10,
        }),
      ).resolves.toBe(true);

      await expect(
        waitForGeminiResumeArtifact("missing00-1111-2222-3333-444444444444", {
          projectLocation: { kind: "posix", path: homeDir },
          env: { GEMINI_CLI_HOME: homeDir },
          timeoutMs: 30,
          pollIntervalMs: 10,
        }),
      ).resolves.toBe(false);
    } finally {
      rmSync(homeDir, { recursive: true, force: true });
    }
  });
});

describe("createGeminiAdapter hook plugin support", () => {
  it("declares Gemini hook plugin metadata", () => {
    const adapter = createGeminiAdapter();

    expect(adapter.capabilities.presentationModes).toEqual(["terminal", "gui"]);
    expect(adapter.createStructuredSession).toBeTypeOf("function");
    expect(adapter.pluginId).toBe("poracode-status@gemini");
    expect(adapter.pluginVersion).toBe("1.2.3");
    expect(adapter.minProtocolVersion).toBe(1);
  });

  it("allows hook-active terminal fallback only for Gemini attention prompts", () => {
    const adapter = createGeminiAdapter();

    expect(
      adapter.shouldApplyTerminalStatusWhileHookActive?.({
        status: "needs_reply",
        attention: "needs_reply",
      }),
    ).toBe(true);
    expect(
      adapter.shouldApplyTerminalStatusWhileHookActive?.({
        status: "working",
        attention: "working",
      }),
    ).toBe(false);
    expect(
      adapter.shouldApplyTerminalStatusWhileHookActive?.({
        status: "idle",
        attention: "none",
      }),
    ).toBe(false);
  });
});

describe("createGeminiAdapter skill roots", () => {
  it("declares Gemini's native shared .agents root", () => {
    const support = createGeminiAdapter().skillSupport;

    expect(support?.roots.map((root) => root.id)).toEqual(["gemini", "agents"]);
    expect(support?.projectionRoots).toBeUndefined();
  });
});

describe("createGeminiAdapter one-shot control policy", () => {
  it("refuses meaningful effort and Fast with zero effects on both lanes", async () => {
    const adapter = createGeminiAdapter();
    // The gemini CLI maps neither carrier in this lane: a meaningful control
    // refuses before any command is built instead of being silently dropped.
    // The builders throw synchronously, so capture through a deferred call.
    for (const [model, effort, fast] of [
      ["gemini-2.5-pro", "high", undefined],
      ["gemini-2.5-pro", undefined, true],
    ] as const) {
      const outcome = await Promise.resolve()
        .then(() =>
          adapter.buildOneShotCommand?.(model, effort, "title", undefined, fast, {
            selection: { model, ...(effort ? { effort } : {}), ...(fast ? { fast } : {}) },
          }),
        )
        .then(
          () => "built",
          (error: unknown) => error,
        );
      expect(outcome).toBeInstanceOf(UnsupportedOneShotControlError);
      expect((outcome as UnsupportedOneShotControlError).axes).toEqual([
        effort ? "effort" : "fast",
      ]);
    }

    // The resume lane enforces the same provider policy before its command.
    const resumeOutcome = await Promise.resolve()
      .then(() =>
        adapter.buildContextExtractionCommand?.(
          { providerSessionId: "s-1", discoveredAt: "2026-10-09T00:00:00.000Z" },
          { kind: "posix", path: "/fixture/repo" },
          "gemini-2.5-pro",
          { selection: { model: "gemini-2.5-pro", effort: "high", fast: true } },
        ),
      )
      .then(
        () => "built",
        (error: unknown) => error,
      );
    expect(resumeOutcome).toBeInstanceOf(UnsupportedOneShotControlError);
    expect((resumeOutcome as UnsupportedOneShotControlError).axes).toEqual(["effort", "fast"]);

    // The legacy default carriers stay present and accepted on both lanes,
    // and --skip-trust prevents status-55 untrusted-workspace exits.
    expect(adapter.defaultOneShotModel).toBe("gemini-3.8-flash");
    const legacy = await adapter.buildOneShotCommand?.(
      "gemini-3.8-flash",
      "",
      "title",
      undefined,
      false,
      { selection: { model: "gemini-3.8-flash", effort: "", fast: false } },
    );
    expect(legacy?.args).toEqual(["-p", "title", "--model", "gemini-3.8-flash", "--skip-trust"]);
    const legacyResume = await adapter.buildContextExtractionCommand?.(
      { providerSessionId: "s-1", discoveredAt: "2026-10-09T00:00:00.000Z" },
      { kind: "posix", path: "/fixture/repo" },
      "gemini-3.8-flash",
      { selection: { model: "gemini-3.8-flash", effort: "", fast: false } },
    );
    expect(legacyResume?.args).toContain("--resume");
    expect(legacyResume?.args).toContain("gemini-3.8-flash");
    expect(legacyResume?.args).toContain("--skip-trust");
    const defaultResume = await adapter.buildContextExtractionCommand?.(
      { providerSessionId: "s-1", discoveredAt: "2026-10-09T00:00:00.000Z" },
      { kind: "posix", path: "/fixture/repo" },
      undefined,
    );
    expect(defaultResume?.args).toContain("gemini-3.8-flash");
    expect(defaultResume?.args).toContain("--skip-trust");
  });
});
