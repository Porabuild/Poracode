import { describe, expect, it } from "vitest";
import type { ProjectLocation, ThreadConfig } from "@/shared/contracts";
import { resolveSharedUpdateCommand } from "@/shared/agents/updateResolver";
import { createKnownSessionRef, primeWslLaunchEnvironment } from "../base";
import { kimiDetectionSpec } from "./detection";
import { createKimiAdapter, resolveKimiEmptyResponseError } from "./index";
import { buildKimiLogoutCommand } from "./kimiLogout";
import { KIMI_TERMINAL_STATUS_RULES } from "./terminal";

const location = { kind: "windows", path: "C:\\repo" } as ProjectLocation;
const config = { mode: "agent" } as ThreadConfig;

describe("createKimiAdapter shape", () => {
  const adapter = createKimiAdapter();

  it("exposes identity metadata", () => {
    expect(adapter.kind).toBe("kimi");
    expect(adapter.label).toBe("Kimi Code");
    expect(adapter.binary).toBe("kimi");
  });

  it("re-exposes the update spec on the adapter", () => {
    expect(adapter.update?.npm).toBe("@moonshot-ai/kimi-code");
    // `kimi upgrade` is an interactive TUI, so there is no `builtIn` updater;
    // the update re-runs the non-interactive install script instead.
    expect(adapter.update?.builtIn).toBeUndefined();
    expect(adapter.update?.installer?.posix).toEqual({
      binary: "sh",
      args: ["-c", "curl -fsSL https://code.kimi.com/kimi-code/install.sh | bash"],
    });
  });

  it("resolves a non-interactive installer update instead of the interactive `kimi upgrade`", () => {
    // The adapter no longer overrides the shared resolver — it drives the
    // update from the detection spec's `installer`, keeping supervisor and the
    // renderer preview in sync.
    expect(adapter.buildUpdateCommand).toBeUndefined();
    expect(
      resolveSharedUpdateCommand({
        update: adapter.update,
        executablePath: "/home/demo/.kimi-code/bin/kimi",
        envKind: "wsl",
      }),
    ).toEqual({
      binary: "sh",
      args: ["-c", "curl -fsSL https://code.kimi.com/kimi-code/install.sh | bash"],
      strategy: "installer",
    });
    expect(
      resolveSharedUpdateCommand({
        update: adapter.update,
        executablePath: "C:\\Users\\demo\\.kimi-code\\bin\\kimi.exe",
        envKind: "windows",
      }),
    ).toEqual({
      ...kimiDetectionSpec.update?.installer?.windows,
      strategy: "installer",
    });
  });

  it("declares terminal + GUI presentation and a structured session factory", () => {
    expect(adapter.capabilities.presentationModes).toEqual(["terminal", "gui"]);
    expect(typeof adapter.createStructuredSession).toBe("function");
  });

  it("provides ACP auth and managed OAuth logout commands", () => {
    expect(typeof adapter.buildAcpAuthCommand).toBe("function");
    expect(typeof adapter.buildAcpLogoutCommand).toBe("function");
  });

  it("neutralizes the browser for the WSL OAuth flow", () => {
    expect(adapter.spawnEnv?.wsl).toEqual({ BROWSER: "/bin/true" });
  });

  it("wires session discovery + watching", () => {
    expect(typeof adapter.discoverSessionRef).toBe("function");
    expect(typeof adapter.watchSessionRef).toBe("function");
    expect(adapter.createInitialSessionRef()).toBeUndefined();
  });

  it("uses Kimi's documented skill directories", () => {
    expect(adapter.skillSupport?.roots).toEqual([
      {
        id: "kimi",
        label: "Kimi Code",
        globalPath: ".kimi-code/skills",
        projectPath: ".kimi-code/skills",
        globalOverride: { env: "KIMI_CODE_HOME", path: "skills" },
      },
      {
        id: "agents",
        label: "Shared agent skills",
        globalPath: ".agents/skills",
        projectPath: ".agents/skills",
      },
    ]);
  });
});

describe("buildKimiLogoutCommand", () => {
  const isWindows = process.platform === "win32";
  const hostEnvKind = isWindows ? "windows" : "posix";

  it("builds the credential-file cleanup spec without any side effect", async () => {
    const logout = await buildKimiLogoutCommand({ envKind: hostEnvKind });
    expect(logout.args).toContain(isWindows ? "-NoLogo" : "-c");
    expect(logout.args.join(" ")).toContain(isWindows ? "Remove-Item" : "rm -f");
    expect(logout.args.join(" ")).toContain(
      isWindows ? "credentials\\kimi-code.json" : "credentials/kimi-code.json",
    );
  });

  it("removes the managed OAuth token inside the selected WSL distro", async () => {
    primeWslLaunchEnvironment("Ubuntu", { shellPath: "/bin/bash", home: "/home/demo" });
    const logout = await buildKimiLogoutCommand({ envKind: "wsl", wslDistro: "Ubuntu" });
    expect(logout.command.toLowerCase()).toContain("wsl");
    expect(logout.args).toContain("Ubuntu");
    expect(logout.args.join(" ")).toContain("credentials/kimi-code.json");
  });

  // Regression: an earlier revision ran the ACP logout RPC inside this
  // builder, so merely asking the adapter for its logout spec signed the user
  // out. dispatchAcpLogout owns the RPC now; the adapter opts in with
  // `preferAcpLogoutRpc`.
  it("is safe to call straight off the adapter, and the RPC is opt-in via dispatch", async () => {
    const adapter = createKimiAdapter();
    expect(adapter.preferAcpLogoutRpc).toBe(true);
    const logout = await adapter.buildAcpLogoutCommand?.({ envKind: hostEnvKind });
    expect(logout?.args.join(" ")).toContain(isWindows ? "Remove-Item" : "rm -f");
  });
});

describe("createKimiAdapter launch / resume argv", () => {
  const adapter = createKimiAdapter();

  it("launches fresh without a sessionRef so discovery can run", async () => {
    const result = await adapter.buildLaunchArgv(location, config, "", undefined, {});
    expect(result.binary).toBe("kimi");
    expect(result.sessionRef).toBeUndefined();
  });

  it("resumes a discovered id with --session", async () => {
    const result = await adapter.buildResumeArgv(
      location,
      config,
      "",
      createKnownSessionRef("sess-123"),
    );
    expect(result.args.slice(0, 2)).toEqual(["--session", "sess-123"]);
  });

  it("falls back to --continue when the ref carries no session id", async () => {
    const result = await adapter.buildResumeArgv(location, config, "", {
      providerSessionId: "",
      discoveredAt: "",
    });
    expect(result.args).toContain("--continue");
  });
});

describe("createKimiAdapter one-shot", () => {
  const adapter = createKimiAdapter();

  it("defaults to the managed Kimi model alias and builds the headless -p command", () => {
    expect(adapter.defaultOneShotModel).toBe("kimi-code/kimi-for-coding");
    expect(adapter.buildOneShotCommand?.("kimi-code/kimi-for-coding", undefined, "hello")).toEqual({
      command: "kimi",
      args: ["-p", "hello", "-m", "kimi-code/kimi-for-coding", "--output-format", "text"],
      stdin: "",
    });
  });

  it("returns undefined without a prompt", () => {
    expect(
      adapter.buildOneShotCommand?.("kimi-code/kimi-for-coding", undefined, undefined),
    ).toBeUndefined();
  });
});

describe("createKimiAdapter terminal heuristics", () => {
  const adapter = createKimiAdapter();

  it("waits beyond Kimi's paste-burst window before submitting direct input", () => {
    expect(adapter.buildDirectInput?.("hello")).toEqual(["hello", "@wait:200", "\r"]);
  });

  it("maps approval prompts, working spinners, and idle hints", () => {
    expect(adapter.detectTerminalStatus?.("Do you want to proceed?")?.status).toBe(
      "needs_approval",
    );
    expect(adapter.detectTerminalStatus?.("Thinking… esc to interrupt")?.status).toBe("working");
    expect(adapter.detectTerminalStatus?.("⠋ working...")?.status).toBe("working");
    expect(adapter.detectTerminalStatus?.("? for shortcuts")?.status).toBe("idle");
    expect(adapter.detectTerminalStatus?.("context: 10% (23.2k/256k)")?.status).toBe("idle");
  });

  // Rendered verbatim by kimi 0.34.0's cache-hint-dialog.ts (verified against
  // the released bundle): title, footer, body line, and the option list. The
  // footer's "Enter select" does not match the generic "Enter to select"
  // pattern, so this only passes through the dedicated cache-hint pattern.
  const KIMI_034_CACHE_HINT_DIALOG = [
    " This session has been idle for 3 hours and is ~48.2k tokens.",
    " ↑↓ navigate · Enter select · Esc cancel",
    "",
    " Cache expired — the next message re-sends the entire history at full price.",
    "",
    "  ❯ Compact and continue    one-time compact cost · cheapest way to keep this topic",
    "    Start a new session     zero context cost · best for a new task",
    "    Continue as-is          full history kept · highest cost per turn",
    "    Don't ask me again",
  ].join("\n");

  it("surfaces 0.34's cache-expiry dialog as needing a reply", () => {
    expect(adapter.detectTerminalStatus?.(KIMI_034_CACHE_HINT_DIALOG)?.status).toBe("needs_reply");
  });

  it("refuses to type the initial prompt into modal dialogs", () => {
    // 0.33's trust dialog (already gated) and 0.34's cache-expiry dialog both
    // swallow keystrokes into a modal list; Enter would pick the default
    // choice instead of submitting the prompt.
    expect(adapter.isReadyForInitialPrompt?.("Trust this folder?")).toBe(false);
    expect(adapter.isReadyForInitialPrompt?.(KIMI_034_CACHE_HINT_DIALOG)).toBe(false);
  });

  it("stays not-ready when the cache dialog floats over a kimi-branded transcript", () => {
    // On resume the transcript renders before the dialog mounts, so the
    // accumulated text can carry the "kimi" header that would otherwise pass
    // the gate.
    const text = `kimi code — resumed session\n\n${KIMI_034_CACHE_HINT_DIALOG}`;
    expect(adapter.isReadyForInitialPrompt?.(text)).toBe(false);
  });

  it("passes the readiness gate on a normal composer", () => {
    expect(adapter.isReadyForInitialPrompt?.("kimi\n? for shortcuts")).toBe(true);
  });
});

describe("resolveKimiEmptyResponseError", () => {
  it("explains the Windows credential rename lock", () => {
    expect(
      resolveKimiEmptyResponseError({
        stopReason: "end_turn",
        stderr: [
          "EPERM: operation not permitted, rename 'C:\\\\Users\\\\demo\\\\.kimi-code\\\\credentials\\\\kimi-code.json.tmp' -> 'C:\\\\Users\\\\demo\\\\.kimi-code\\\\credentials\\\\kimi-code.json'",
        ],
      }).message,
    ).toContain("another process is using the credential file");
  });

  it("reports an actionable error for any other empty Kimi turn", () => {
    expect(resolveKimiEmptyResponseError({ stopReason: "end_turn", stderr: [] }).message).toContain(
      "without returning a response",
    );
  });
});

describe("KIMI_TERMINAL_STATUS_RULES", () => {
  it("declares unique compilable rules and wires them onto the adapter", () => {
    const rules = KIMI_TERMINAL_STATUS_RULES;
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
    expect(createKimiAdapter().terminalStatusRules).toBe(rules);
  });
});
