import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { capabilitiesForPresentation } from "@/shared/agentSelection";

vi.mock("../publicRegistryTransport", () => ({
  fetchPublicRegistry: async (request: {
    source: string;
    target?: string;
    url?: string;
  }): Promise<{ status: number; body: Buffer }> => {
    const target = request.target ? encodeURIComponent(request.target) : "";
    const url =
      request.source === "agent-version"
        ? request.url
        : request.source === "homebrew-cask"
          ? `https://raw.githubusercontent.com/Homebrew/homebrew-cask/HEAD/Casks/${request.target?.[0]?.toLowerCase()}/${target}.rb`
          : request.source === "homebrew-formula"
            ? `https://formulae.brew.sh/api/formula/${target}.json`
            : request.source === "npm-versions"
              ? `https://registry.npmjs.org/${target}`
              : `https://registry.npmjs.org/${target}/latest`;
    if (!url) throw new Error(`Missing URL for registry source ${request.source}`);
    const response = await fetch(url);
    const shaped = response as Response & {
      json?: () => Promise<unknown>;
      text?: () => Promise<string>;
    };
    const body =
      typeof shaped.arrayBuffer === "function"
        ? Buffer.from(await shaped.arrayBuffer())
        : typeof shaped.json === "function"
          ? Buffer.from(JSON.stringify(await shaped.json()) ?? "null")
          : Buffer.from((await shaped.text?.()) ?? "");
    return { status: response.status ?? (response.ok ? 200 : 500), body };
  },
}));
import type { McpServer, ProjectLocation, ThreadConfig } from "@/shared/contracts";
import type { OscNotification, OscTitle } from "@/shared/osc";
import { createKnownSessionRef } from "../base";
import { GROK_AUTOMATION_RULES } from "./argv";
import { grokDetectionSpec } from "./detection";
import { createGrokAdapter } from "./index";
import {
  clearLatestVersionCache,
  getLatestVersionForAdapter,
  resolveUpdateCommand,
} from "../updateAgent";

describe("createGrokAdapter updates", () => {
  const adapter = createGrokAdapter();
  it("names the CLI and ACP presentations of the existing Grok adapter", () => {
    expect(adapter.label).toBe("Grok Build");
    expect(capabilitiesForPresentation(adapter.capabilities, "terminal").runtimeLabel).toBe("CLI");
    expect(capabilitiesForPresentation(adapter.capabilities, "gui").runtimeLabel).toBe("ACP");
  });
  it("defers shared OAuth until MCP connection", () => {
    expect(adapter.supportsDeferredMcpAuthorization).toBe(true);
  });
  const status = {
    kind: "grok",
    label: "Grok Build",
    installed: true,
    authState: "unknown" as const,
    capabilities: grokDetectionSpec.capabilities,
    executablePath:
      "C:\\Users\\me\\AppData\\Roaming\\fnm\\node-versions\\v24\\installation\\grok.cmd",
  };

  it("runs npm directly and allows only Grok's required install script on Windows", () => {
    expect(resolveUpdateCommand(adapter, status, { envKind: "windows" })).toEqual({
      binary: "npm",
      args: ["install", "-g", "@xai-official/grok@latest", "--allow-scripts=@xai-official/grok"],
      strategy: "npm-global",
    });
  });

  it("keeps the self-updater for other Windows installation channels", () => {
    expect(
      resolveUpdateCommand(
        adapter,
        { ...status, executablePath: "E:\\grok-install\\grok.exe" },
        { envKind: "windows" },
      ),
    ).toEqual({
      binary: "grok",
      args: ["update"],
      strategy: "built-in",
    });
  });

  it("uses the owner of the actual npm symlink target or Homebrew cask", () => {
    const executablePath = "/opt/homebrew/bin/grok";
    expect(
      resolveUpdateCommand(
        adapter,
        { ...status, executablePath },
        { envKind: "posix" },
        {
          installPath: "/opt/homebrew/lib/node_modules/@xai-official/grok/bin/grok",
        },
      ),
    ).toMatchObject({ strategy: "npm-global", binary: "npm" });
    expect(
      resolveUpdateCommand(
        adapter,
        { ...status, executablePath },
        { envKind: "posix" },
        {
          installPath: "/opt/homebrew/Caskroom/grok-build/1.0.98/grok-1.0.98-macos-aarch64",
        },
      ),
    ).toEqual({ strategy: "brew", binary: "brew", args: ["upgrade", "--cask", "grok-build"] });
  });

  it("keeps live version checks and their cache separate by installation channel", async () => {
    clearLatestVersionCache();
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(new Response("2.0.9\n"))
      .mockResolvedValueOnce(new Response("1.0.100\n"))
      .mockResolvedValueOnce(Response.json({ version: "1.0.100" }))
      .mockResolvedValueOnce(new Response('cask "grok-build" do\n  version "1.0.98"\nend'));
    vi.stubGlobal("fetch", fetch);
    const latest = (version: string, executablePath: string) =>
      getLatestVersionForAdapter(adapter, {
        getStatus: () => ({ ...status, version, executablePath }),
      });
    const unifiedPath = "/home/demo/.grok/bin/agent-host-2.0.9";
    const legacyPath = "/home/demo/.grok/bin/grok-1.0.98";
    try {
      await expect(latest("2.0.9", unifiedPath)).resolves.toEqual({
        version: "2.0.9",
        source: "version-url",
      });
      await expect(latest("1.0.98", legacyPath)).resolves.toEqual({
        version: "1.0.100",
        source: "version-url",
      });
      await expect(
        latest("1.0.98", "/opt/homebrew/lib/node_modules/@xai-official/grok/bin/grok"),
      ).resolves.toEqual({ version: "1.0.100", source: "npm" });
      await expect(
        latest("1.0.98", "/opt/homebrew/Caskroom/grok-build/1.0.98/grok"),
      ).resolves.toEqual({ version: "1.0.98", source: "homebrew-cask" });
      await expect(latest("2.0.9", unifiedPath)).resolves.toMatchObject({ version: "2.0.9" });
      expect(fetch.mock.calls.map(([url]) => url)).toEqual([
        "https://x.ai/cli/unified/latest",
        "https://x.ai/cli/stable",
        "https://registry.npmjs.org/%40xai-official%2Fgrok/latest",
        "https://raw.githubusercontent.com/Homebrew/homebrew-cask/HEAD/Casks/g/grok-build.rb",
      ]);
    } finally {
      vi.unstubAllGlobals();
      clearLatestVersionCache();
    }
  });

  it("uses the unified CLI feed for an SDK-only status without reading the SDK version", () => {
    const { executablePath: _path, ...sdkOnly } = status;
    expect(
      adapter.resolveLatestVersionUpdateInfo?.(
        {
          ...sdkOnly,
          runtimeVariants: {
            acp: {
              presentationMode: "gui",
              installed: false,
              authState: "unknown",
              authUsesProviderLogin: true,
              capabilities: status.capabilities,
            },
            sdk: {
              presentationMode: "gui",
              installed: true,
              authState: "authenticated",
              authUsesProviderLogin: false,
              version: "1.5.3",
              capabilities: status.capabilities,
            },
          },
        },
        undefined,
      )?.latestVersionUrls?.[0],
    ).toBe("https://x.ai/cli/unified/latest");
  });

  it.each(["posix", "wsl"] as const)(
    "keeps the built-in updater for native Grok installs on %s",
    (envKind) => {
      expect(
        resolveUpdateCommand(
          adapter,
          { ...status, executablePath: "/home/demo/.grok/bin/grok" },
          { envKind },
        ),
      ).toEqual({ binary: "grok", args: ["update"], strategy: "built-in" });
    },
  );
});

function oscTitle(text: string, code: 0 | 1 | 2 = 0): OscTitle {
  return { code, text };
}

function oscNotify(body: string, code: 9 | 99 | 777 = 9): OscNotification {
  return { code, title: "", body, payload: undefined };
}

// Observed live from grok PTY captures (0.1.218, re-verified on 0.2.118 —
// idle title is still plain "grok"):
//   OSC 0 "grok"                       (idle, frequent)
//   OSC 0 "⠴ - Waiting - grok"         (working, braille frames ⠴ / ⠦)
//   OSC 9 "4;0;0"                      (iTerm2 progress: clear → idle)
// No OSC 777 / 99 / 133 / 633 / 1337 emitted in the same run.
describe("createGrokAdapter handleOscTitle", () => {
  const adapter = createGrokAdapter();

  it("maps Grok's '⠴/⠦ - Waiting - grok' braille spinner to working", () => {
    for (const glyph of ["⠴", "⠦"]) {
      expect(adapter.handleOscTitle?.(oscTitle(`${glyph} - Waiting - grok`))).toEqual({
        status: "working",
        attention: "working",
        corroborated: true,
      });
    }
  });

  it("accepts any braille glyph in the U+2800–U+28FF range", () => {
    for (const glyph of ["⠀", "⠁", "⣾", "⣿"]) {
      expect(adapter.handleOscTitle?.(oscTitle(`${glyph} task`))?.status).toBe("working");
    }
  });

  it("returns null for Grok's idle title (plain 'grok')", () => {
    expect(adapter.handleOscTitle?.(oscTitle("grok"))).toBeNull();
  });

  it("returns null when the braille glyph is not at the start of the title", () => {
    expect(adapter.handleOscTitle?.(oscTitle("grok ⠴"))).toBeNull();
  });
});

describe("createGrokAdapter handleOscNotification (iTerm2 OSC 9;4 progress)", () => {
  const adapter = createGrokAdapter();

  it("maps state 0 (remove progress) to idle — Grok's observed turn-end signal", () => {
    for (const body of ["4;0", "4;0;", "4;0;0"]) {
      expect(adapter.handleOscNotification?.(oscNotify(body))).toEqual({
        status: "idle",
        attention: "none",
        corroborated: true,
      });
    }
  });

  it("maps state 1 / 3 to working", () => {
    expect(adapter.handleOscNotification?.(oscNotify("4;1;42"))?.status).toBe("working");
    expect(adapter.handleOscNotification?.(oscNotify("4;3;0"))?.status).toBe("working");
  });

  it("ignores OSC 9 bodies outside the 9;4 progress sub-protocol", () => {
    expect(adapter.handleOscNotification?.(oscNotify("Hello from some other agent"))).toBeNull();
    expect(adapter.handleOscNotification?.(oscNotify(""))).toBeNull();
  });

  it("ignores OSC 777 / OSC 99 — Grok only emits iTerm2 OSC 9", () => {
    expect(adapter.handleOscNotification?.(oscNotify("4;0", 777))).toBeNull();
    expect(adapter.handleOscNotification?.(oscNotify("4;3;0", 99))).toBeNull();
  });
});

describe("createGrokAdapter OSC plumbing", () => {
  it("keeps OSC parsing active alongside the L1 hook plugin", () => {
    const adapter = createGrokAdapter();
    expect(adapter.oscHintsDeferToHookPlugin).toBeUndefined();
  });
});

describe("createGrokAdapter skill roots", () => {
  it("uses the native shared root without creating Grok projections", () => {
    const support = createGrokAdapter().skillSupport;

    expect(support?.roots.map((root) => root.id)).toContain("agents");
    expect(support?.projectionRoots).toBeUndefined();
  });
});

describe("createGrokAdapter goal controls", () => {
  const adapter = createGrokAdapter();

  it("maps Grok-supported goal actions to native slash commands", () => {
    expect(adapter.buildGoalControlPrompt?.({ action: "pause" })).toBe("/goal pause");
    expect(adapter.buildGoalControlPrompt?.({ action: "resume" })).toBe("/goal resume");
    expect(adapter.buildGoalControlPrompt?.({ action: "clear" })).toBe("/goal clear");
  });

  it("does not advertise an in-place edit command that Grok lacks", () => {
    expect(
      adapter.buildGoalControlPrompt?.({ action: "edit", objective: "Replacement goal" }),
    ).toBeUndefined();
  });
});

describe("grokDetectionSpec", () => {
  it("uses device auth for WSL login to avoid localhost callback nonce mismatches", () => {
    expect(typeof grokDetectionSpec.loginCommand).toBe("function");
    const loginCommand =
      typeof grokDetectionSpec.loginCommand === "function"
        ? grokDetectionSpec.loginCommand({
            location: {
              kind: "wsl",
              distro: "Ubuntu",
              linuxPath: "/home/demo/project",
              uncPath: "\\\\wsl.localhost\\Ubuntu\\home\\demo\\project",
            },
            executablePath: "grok",
          })
        : grokDetectionSpec.loginCommand;

    expect(loginCommand).toBe("grok login --device-auth");
  });

  it("keeps normal OAuth login for native Windows", () => {
    const loginCommand =
      typeof grokDetectionSpec.loginCommand === "function"
        ? grokDetectionSpec.loginCommand({
            location: { kind: "windows", path: "C:\\repo" },
            executablePath: "grok",
          })
        : grokDetectionSpec.loginCommand;

    expect(loginCommand).toBe("grok login");
  });
});

describe("createGrokAdapter buildLaunchArgv / buildResumeArgv session flags", () => {
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const SESSION_ID = "11111111-2222-4333-8444-555555555555";
  const config = { model: "grok-4.5", mode: "agent" } as ThreadConfig;
  let grokHome: string;
  let projectDir: string;
  let location: ProjectLocation;
  let previousGrokHome: string | undefined;

  beforeEach(() => {
    grokHome = mkdtempSync(join(tmpdir(), "grok-home-"));
    projectDir = join(tmpdir(), "grok-proj");
    previousGrokHome = process.env["GROK_HOME"];
    process.env["GROK_HOME"] = grokHome;
    location = { kind: "windows", path: projectDir } as ProjectLocation;
  });

  afterEach(() => {
    if (previousGrokHome === undefined) delete process.env["GROK_HOME"];
    else process.env["GROK_HOME"] = previousGrokHome;
    rmSync(grokHome, { recursive: true, force: true });
  });

  it("pre-assigns a fresh UUID with -s and returns it as the session ref", async () => {
    const adapter = createGrokAdapter();
    const result = await adapter.buildLaunchArgv(location, config, "", undefined, {});
    expect(result.args[0]).toBe("--no-auto-update");
    expect(result.args.slice(1, 3)).toEqual(["--rules", GROK_AUTOMATION_RULES]);
    expect(result.args[3]).toBe("-s");
    expect(result.args[4]).toMatch(UUID_RE);
    expect(result.sessionRef?.providerSessionId).toBe(result.args[4]);
  });

  it("resumes a known id with -r when the session dir has materialized", async () => {
    mkdirSync(join(grokHome, "sessions", encodeURIComponent(projectDir), SESSION_ID), {
      recursive: true,
    });
    const adapter = createGrokAdapter();
    const result = await adapter.buildLaunchArgv(
      location,
      config,
      "",
      createKnownSessionRef(SESSION_ID),
      {},
    );
    expect(result.args.slice(0, 5)).toEqual([
      "--no-auto-update",
      "--rules",
      GROK_AUTOMATION_RULES,
      "-r",
      SESSION_ID,
    ]);
    expect(result.sessionRef?.providerSessionId).toBe(SESSION_ID);
  });

  it("re-assigns a known id with -s when the session never materialized", async () => {
    const adapter = createGrokAdapter();
    const result = await adapter.buildLaunchArgv(
      location,
      config,
      "",
      createKnownSessionRef(SESSION_ID),
      {},
    );
    expect(result.args.slice(0, 5)).toEqual([
      "--no-auto-update",
      "--rules",
      GROK_AUTOMATION_RULES,
      "-s",
      SESSION_ID,
    ]);
    expect(result.sessionRef?.providerSessionId).toBe(SESSION_ID);
  });

  it("resumes a known UUID after the project directory moves", async () => {
    const originalProjectDir = join(tmpdir(), "grok-original-proj");
    mkdirSync(join(grokHome, "sessions", encodeURIComponent(originalProjectDir), SESSION_ID), {
      recursive: true,
    });

    const adapter = createGrokAdapter();
    const result = await adapter.buildLaunchArgv(
      location,
      config,
      "",
      createKnownSessionRef(SESSION_ID),
      {},
    );
    expect(result.args.slice(0, 5)).toEqual([
      "--no-auto-update",
      "--rules",
      GROK_AUTOMATION_RULES,
      "-r",
      SESSION_ID,
    ]);
  });

  it("buildResumeArgv applies the same materialization fallback", async () => {
    const adapter = createGrokAdapter();
    const fresh = await adapter.buildResumeArgv(
      location,
      config,
      "",
      createKnownSessionRef(SESSION_ID),
    );
    expect(fresh.args.slice(0, 5)).toEqual([
      "--no-auto-update",
      "--rules",
      GROK_AUTOMATION_RULES,
      "-s",
      SESSION_ID,
    ]);

    mkdirSync(join(grokHome, "sessions", encodeURIComponent(projectDir), SESSION_ID), {
      recursive: true,
    });
    const materialized = await adapter.buildResumeArgv(
      location,
      config,
      "",
      createKnownSessionRef(SESSION_ID),
    );
    expect(materialized.args.slice(0, 5)).toEqual([
      "--no-auto-update",
      "--rules",
      GROK_AUTOMATION_RULES,
      "-r",
      SESSION_ID,
    ]);
  });

  it("does not project custom MCP servers into Grok's global config", async () => {
    const server = {
      id: "vercel",
      name: "Vercel",
      description: "",
      enabled: true,
      timeoutMs: 30_000,
      transport: { type: "http", url: "https://mcp.vercel.com", headers: {} },
    } satisfies McpServer;
    const adapter = createGrokAdapter();
    await adapter.buildLaunchArgv(location, config, "", undefined, {
      mcpServers: [server],
    });
    await adapter.buildResumeArgv(location, config, "", createKnownSessionRef(SESSION_ID), {
      mcpServers: [server],
    });

    expect(existsSync(join(grokHome, "config.toml"))).toBe(false);
    expect(existsSync(join(grokHome, ".poracode-managed-mcp.json"))).toBe(false);
  });
});

describe("createGrokAdapter L1 hook plugin support", () => {
  it("declares poracode-status@grok with protocol version 1", () => {
    const adapter = createGrokAdapter();
    expect(adapter.pluginId).toBe("poracode-status@grok");
    expect(adapter.minProtocolVersion).toBe(1);
    expect(typeof adapter.pluginVersion).toBe("string");
    expect(adapter.pluginVersion?.length ?? 0).toBeGreaterThan(0);
  });

  it("returns no extra args/env from pluginLaunchExtras (auto-loaded global hooks)", async () => {
    const adapter = createGrokAdapter();
    const extras = await adapter.pluginLaunchExtras?.({ envKind: "posix" });
    expect(extras).toEqual({});
    expect(extras?.args).toBeUndefined();
    expect(extras?.env).toBeUndefined();
  });
});

describe("createGrokAdapter one-shot", () => {
  const adapter = createGrokAdapter();

  it("defaults to the model grok advertises as current and builds the headless -p command", () => {
    // `grok models` and the ACP handshake both report grok-4.6 as the default
    // on 1.0.5 (grok-4.5 stays selectable). Utility runs follow that default.
    expect(adapter.defaultOneShotModel).toBe("grok-4.6");
    expect(adapter.buildOneShotCommand?.("grok-4.6", "low", "hello")).toEqual({
      command: "grok",
      args: [
        "--no-auto-update",
        "-p",
        "hello",
        "-m",
        "grok-4.6",
        "--reasoning-effort",
        "low",
        "--always-approve",
      ],
      stdin: "",
      env: { CURSOR_API_KEY: "", GROK_BUILD_API_KEY: "", CURSOR_AUTH_TOKEN: "" },
    });
  });

  it("returns undefined without a prompt", () => {
    expect(adapter.buildOneShotCommand?.("grok-4.6", undefined, "")).toBeUndefined();
  });
});
