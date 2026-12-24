import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  BUILT_IN_MCP_SERVER_TOOL_COUNTS,
  BUILT_IN_MCP_SERVER_TOOL_NAMES,
  builtInMcpServerDisabledSchema,
  builtInMcpDisabledToolsSchema,
  discoverExternalMcpServersPayloadSchema,
  isReservedMcpServerName,
  isValidMcpServerName,
  isValidMcpServerUrl,
  mcpExternalServerCandidateSchema,
  mcpServerSchema,
  mergeMcpServers,
  normalizeBuiltInMcpDisabledTools,
  resolveEnabledMcpServers,
  resolveNewThreadMcpConfig,
  resolveLaunchPluginOverrides,
  resolveMcpLaunchSnapshot,
  type McpServer,
} from "./mcpServer";
import {
  ADVERTISED_TOOLS as advertisedBrowserTools,
  TOOLS as browserTools,
} from "@/main/browser-host/mcp/tools/specs";
import {
  ADVERTISED_CHROME_TOOLS as advertisedChromeTools,
  CHROME_TOOLS as chromeTools,
} from "@/main/browser-host/external/chromeTools";

const CROSSAGENT_TOOL_NAMES = [
  "run_workflow",
  "list_agents",
  "get_agent",
  "crew_instructions",
  "spawn_agent",
  "list_routing_preferences",
  "set_routing_preference",
  "remove_routing_preference",
  "wait_for_agent",
  "get_status",
  "list_runs",
  "steer_agent",
  "cancel",
] as const;

const rustAppControlsSource = [
  "catalog",
  "catalog_order",
  "git",
  "git_remote",
  "git_text",
  "worktrees",
  "files",
  "terminals",
  "project_actions",
  "workspaces",
  "experiments",
  "threads",
  "thread_launch",
  "handoff",
  "thread_lifecycle",
  "thread_runtime",
  "projects",
  "notes",
  "memory",
  "reviews/specs",
  "pr_watches",
  "provider_hooks",
  "desktop",
  "devices",
  "transfer",
]
  .map((name) => readFileSync(`native/hostd/src/app_controls/${name}.rs`, "utf8"))
  .join("\n");
const rustAdvertisedAppControlsTools = [
  ...rustAppControlsSource.matchAll(/(?:tool|read|write|spec)\(\s*\n\s*"([^"]+)"/g),
].map((match) => match[1]!);
const rustComputerUseSource = readFileSync("native/hostd/src/computer_use/tools.rs", "utf8");
const rustComputerUseToolNames = [
  ...rustComputerUseSource.matchAll(/tool\(\s*\n\s*"([^"]+)"/g),
].map((match) => match[1]!);

function server(id: string, name: string, enabled = true): McpServer {
  return {
    id,
    name,
    description: "",
    enabled,
    timeoutMs: 30_000,
    transport: { type: "stdio", command: "node", args: [], env: {} },
  };
}

describe("resolveNewThreadMcpConfig", () => {
  const settings = {
    enabledMcpServers: { browser: true, crossagents: true, chrome: true, "computer-use": true },
    disabledBuiltInMcpServers: {},
  };
  const location = { kind: "posix", path: "/repo" } as const;

  it("uses standing defaults and respects hard disables", () => {
    expect(resolveNewThreadMcpConfig(settings, {}, "gui", location)).toEqual({
      browserMcp: true,
      crossagentMcp: true,
      chromeMcp: true,
      computerUse: true,
    });
    expect(
      resolveNewThreadMcpConfig(
        { ...settings, disabledBuiltInMcpServers: { browser: true } },
        {},
        "gui",
        location,
        { browser: true },
      ),
    ).not.toHaveProperty("browserMcp");
  });

  it("respects provider scopes and WSL availability", () => {
    expect(
      resolveNewThreadMcpConfig(settings, { mcpScope: { gui: "none" } }, "gui", location),
    ).toEqual({});
    expect(resolveNewThreadMcpConfig(settings, {}, "terminal", location)).toEqual({});
    expect(
      resolveNewThreadMcpConfig(settings, {}, "gui", {
        kind: "wsl",
        distro: "Ubuntu",
        linuxPath: "/repo",
        uncPath: "\\\\wsl$\\Ubuntu\\repo",
      }),
    ).toEqual({ browserMcp: true, crossagentMcp: true });
  });

  it("keeps per-draft mentions and implicit client tools separate from standing defaults", () => {
    expect(
      resolveNewThreadMcpConfig(
        { ...settings, enabledMcpServers: {} },
        {},
        "gui",
        location,
        { browser: true },
        ["computer-use"],
      ),
    ).toEqual({ browserMcp: true, computerUse: true });
    expect(settings.enabledMcpServers).toEqual({
      browser: true,
      crossagents: true,
      chrome: true,
      "computer-use": true,
    });
  });
});

it("resolves individual custom MCP choices after project overrides without changing defaults", () => {
  const global = [server("global", "tool"), server("off", "off", false)];
  const project = [server("project", "TOOL", false)];
  const settings = {
    mcpServers: global,
    disabledBuiltInMcpServers: {},
    disabledBuiltInMcpTools: {},
  };
  expect(resolveMcpLaunchSnapshot(settings, { mcpServers: project }).mcpServers).toEqual([]);
  expect(
    resolveMcpLaunchSnapshot(
      settings,
      { mcpServers: project },
      { project: true, off: true },
    ).mcpServers.map((entry) => entry.id),
  ).toEqual(["project", "off"]);
  expect(resolveMcpLaunchSnapshot(settings, null, { global: false }).mcpServers).toEqual([]);
  expect(project[0]?.enabled).toBe(false);
  expect(global[1]?.enabled).toBe(false);
});

it("carries project plugin switches in the launch snapshot beneath thread choices", () => {
  const settings = { mcpServers: [], disabledBuiltInMcpServers: {}, disabledBuiltInMcpTools: {} };
  expect(
    resolveMcpLaunchSnapshot(settings, { pluginOverrides: {} }).projectPluginOverrides,
  ).toEqual({});
  const snapshot = resolveMcpLaunchSnapshot(settings, {
    pluginOverrides: { sentry: true, linear: false },
  });
  expect(snapshot.projectPluginOverrides).toEqual({ sentry: true, linear: false });
  expect(
    resolveLaunchPluginOverrides(snapshot.projectPluginOverrides, { linear: true, figma: false }),
  ).toEqual({ sentry: true, linear: true, figma: false });
  expect(resolveLaunchPluginOverrides(undefined, undefined)).toBeUndefined();
  expect(resolveLaunchPluginOverrides({}, {})).toBeUndefined();
  expect(resolveLaunchPluginOverrides(undefined, { figma: true })).toEqual({ figma: true });
});

it("ignores a legacy Poracode server disable while preserving other server and tool restrictions", () => {
  expect(
    resolveMcpLaunchSnapshot({
      mcpServers: [],
      disabledBuiltInMcpServers: { "app-controls": true, browser: true },
      disabledBuiltInMcpTools: { "app-controls": ["create_thread"] },
    }),
  ).toEqual({
    mcpServers: [],
    disabledBuiltInMcpServerIds: ["browser"],
    disabledBuiltInMcpTools: { "app-controls": ["create_thread"] },
    projectPluginOverrides: {},
  });
});

describe("mcpServerSchema", () => {
  it("keeps the disabled-tools schema transform-free for the remote-v3 wire", () => {
    // Legacy normalization lives at the settings load boundary
    // (normalizeBuiltInMcpDisabledTools); parsing itself must not transform.
    expect(
      builtInMcpDisabledToolsSchema.parse({
        chrome: ["chrome_click", "click"],
        browser: ["fill"],
      }),
    ).toEqual({ chrome: ["chrome_click", "click"], browser: ["fill"] });
  });
  it("normalizeBuiltInMcpDisabledTools maps the legacy Chrome catalogue to short ids", () => {
    expect(
      normalizeBuiltInMcpDisabledTools({
        chrome: ["chrome_click", "click", "chrome_eval", "disable"],
        browser: ["fill"],
      }),
    ).toEqual({ chrome: ["click", "eval", "disable"], browser: ["fill"] });
  });

  it("normalizeBuiltInMcpDisabledTools keeps a browser-only map unchanged", () => {
    expect(normalizeBuiltInMcpDisabledTools({ browser: ["fill"] })).toEqual({
      browser: ["fill"],
    });
  });

  it("normalizeBuiltInMcpDisabledTools keeps an empty map empty", () => {
    expect(normalizeBuiltInMcpDisabledTools({})).toEqual({});
  });
  it("normalizes defaults for a canonical stdio server", () => {
    expect(
      mcpServerSchema.parse({
        id: "one",
        name: "my-server",
        transport: { type: "stdio", command: "node" },
      }),
    ).toEqual({
      id: "one",
      name: "my-server",
      description: "",
      enabled: true,
      timeoutMs: 30_000,
      transport: { type: "stdio", command: "node", args: [], env: {} },
    });
  });

  it("isReservedMcpServerName accepts a mixed-case poracode name", () => {
    expect(isReservedMcpServerName("PoRaCoDe")).toBe(true);
  });

  it("isReservedMcpServerName accepts computer_use", () => {
    expect(isReservedMcpServerName("computer_use")).toBe(true);
  });

  it("isValidMcpServerName rejects the reserved browser name", () => {
    expect(isValidMcpServerName("browser")).toBe(false);
  });

  it("isValidMcpServerName accepts a custom.server name", () => {
    expect(isValidMcpServerName("custom.server")).toBe(true);
  });

  it("mcpServerSchema rejects a reserved Chrome server name", () => {
    expect(
      mcpServerSchema.safeParse({
        id: "reserved",
        name: "Chrome",
        transport: { type: "http", url: "https://example.test/mcp" },
      }).success,
    ).toBe(false);
  });

  it("isValidMcpServerUrl accepts a versioned https URL", () => {
    expect(isValidMcpServerUrl("https://example.test/mcp?version=1")).toBe(true);
  });

  it("isValidMcpServerUrl rejects embedded URL credentials", () => {
    expect(isValidMcpServerUrl("https://user:password@example.test/mcp")).toBe(false);
  });

  it("isValidMcpServerUrl rejects a URL fragment", () => {
    expect(isValidMcpServerUrl("https://example.test/mcp#token=secret")).toBe(false);
  });

  it("accepts a sparse built-in disable map", () => {
    expect(builtInMcpServerDisabledSchema.parse({})).toEqual({});
    expect(builtInMcpServerDisabledSchema.parse({ browser: true })).toEqual({ browser: true });
  });

  it("keeps built-in tool counts aligned with full permission catalogs and advertised subsets", () => {
    const appControlNames = BUILT_IN_MCP_SERVER_TOOL_NAMES["app-controls"];
    expect(appControlNames.length).toBeGreaterThan(0);
    expect(new Set(appControlNames).size).toBe(appControlNames.length);
    expect(BUILT_IN_MCP_SERVER_TOOL_NAMES).toEqual({
      browser: browserTools.map((tool) => tool.name),
      crossagents: [...CROSSAGENT_TOOL_NAMES],
      chrome: chromeTools.map((tool) => tool.name),
      "computer-use": rustComputerUseToolNames,
      "app-controls": appControlNames,
    });
    expect(BUILT_IN_MCP_SERVER_TOOL_COUNTS).toEqual({
      browser: browserTools.length,
      crossagents: CROSSAGENT_TOOL_NAMES.length,
      chrome: chromeTools.length,
      "computer-use": rustComputerUseToolNames.length,
      "app-controls": appControlNames.length,
    });
    expect(BUILT_IN_MCP_SERVER_TOOL_NAMES.browser).toEqual(
      expect.arrayContaining(advertisedBrowserTools.map((tool) => tool.name)),
    );
    expect(BUILT_IN_MCP_SERVER_TOOL_NAMES.chrome).toEqual(
      expect.arrayContaining(advertisedChromeTools.map((tool) => tool.name)),
    );
    expect(rustAdvertisedAppControlsTools.length).toBeGreaterThan(0);
    expect(appControlNames).toEqual(expect.arrayContaining(rustAdvertisedAppControlsTools));
  });
});

describe("external MCP discovery contracts", () => {
  it("requires workspace locations and rejects locations for host-only user discovery", () => {
    const projectLocation = { kind: "windows", path: "C:\\workspace" } as const;
    expect(discoverExternalMcpServersPayloadSchema.safeParse({ sourceScope: "user" }).success).toBe(
      true,
    );
    expect(
      discoverExternalMcpServersPayloadSchema.safeParse({
        sourceScope: "user",
        projectLocation,
      }).success,
    ).toBe(false);
    expect(
      discoverExternalMcpServersPayloadSchema.safeParse({ sourceScope: "workspace" }).success,
    ).toBe(false);
    expect(
      discoverExternalMcpServersPayloadSchema.safeParse({
        sourceScope: "workspace",
        projectLocation,
      }).success,
    ).toBe(true);
  });

  it("accepts only the supported external candidate reasons", () => {
    const candidate = {
      id: "external-one",
      name: "external-one",
      enabled: true,
      timeoutMs: 30_000,
      transport: { type: "stdio", command: "node" },
    };
    for (const unsupportedReason of ["authentication", "tool-restrictions", "sensitive-values"]) {
      expect(
        mcpExternalServerCandidateSchema.safeParse({ ...candidate, unsupportedReason }).success,
      ).toBe(true);
    }
    expect(
      mcpExternalServerCandidateSchema.safeParse({
        ...candidate,
        unsupportedReason: "unknown",
      }).success,
    ).toBe(false);
  });
});

describe("MCP resolution", () => {
  it("lets a project entry override a global entry case-insensitively", () => {
    const merged = mergeMcpServers(
      [server("global", "Memory"), server("other", "docs")],
      [server("project", "memory", false)],
    );
    expect(merged.map((item) => item.id)).toEqual(["project", "other"]);
    expect(resolveEnabledMcpServers(merged).map((item) => item.name)).toEqual(["docs"]);
  });
});
