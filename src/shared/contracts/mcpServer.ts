import { z } from "zod";
import { agentKindSchema, projectLocationSchema } from "./common";
import type { ProjectLocation, ThreadPresentationMode } from "./common";
import { resolveComposerMcpScope, type AgentCapability } from "./agent";
import { nonEmptyPluginOverrides, type ThreadConfig } from "./config";

export const DEFAULT_MCP_SERVER_TIMEOUT_MS = 30_000;

/** Standard MCP hints that help providers select and authorize tools safely. */
export interface McpToolAnnotations {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

/** Stable ids for the MCP servers provided by Poracode itself. */
export const BUILT_IN_MCP_SERVER_IDS = [
  "browser",
  "crossagents",
  "chrome",
  "computer-use",
  "app-controls",
] as const;
export type BuiltInMcpServerId = (typeof BUILT_IN_MCP_SERVER_IDS)[number];

/** Provider-visible names used by the built-in servers. */
export const BUILT_IN_MCP_SERVER_NAMES: Record<BuiltInMcpServerId, string> = {
  browser: "browser",
  crossagents: "crossagents",
  chrome: "chrome",
  "computer-use": "computer_use",
  "app-controls": "poracode",
};

/** Tool catalogs advertised by each Poracode-owned MCP server. */
export const BUILT_IN_MCP_SERVER_TOOL_NAMES = {
  browser: [
    "api",
    "perform",
    "enable",
    "disable",
    "list_tabs",
    "new_tab",
    "open",
    "activate_tab",
    "close_tab",
    "navigate",
    "back",
    "forward",
    "reload",
    "get_url",
    "get_title",
    "screenshot",
    "query",
    "wait_for",
    "click",
    "dblclick",
    "focus",
    "type",
    "fill",
    "check",
    "uncheck",
    "select",
    "eval",
    "snapshot",
    "inspect",
    "get",
    "is",
    "find",
    "hover",
    "press",
    "wait",
    "scroll",
    "wait_for_url",
    "wait_for_text",
    "wait_for_js",
    "console",
    "requests",
    "cookies",
    "storage",
    "dialog",
    "frames",
    "addscript",
    "addstyle",
  ],
  crossagents: [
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
  ],
  chrome: [
    "status",
    "enable",
    "disable",
    "list_tabs",
    "open",
    "attach",
    "navigate",
    "reload",
    "get_url",
    "get_title",
    "screenshot",
    "perform",
    "back",
    "forward",
    "query",
    "wait_for",
    "click",
    "dblclick",
    "focus",
    "type",
    "fill",
    "check",
    "uncheck",
    "select",
    "eval",
    "snapshot",
    "get",
    "is",
    "find",
    "hover",
    "press",
    "wait",
    "scroll",
    "wait_for_url",
    "wait_for_text",
    "wait_for_js",
    "cookies",
    "storage",
    "frames",
  ],
  "computer-use": [
    "api",
    "enable",
    "disable",
    "list_apps",
    "list_windows",
    "launch_app",
    "get_window",
    "get_window_state",
    "find_elements",
    "invoke_element",
    "set_element_value",
    "activate_window",
    "perform",
    "click",
    "press_key",
    "type_text",
    "scroll",
    "drag",
  ],
  "app-controls": [
    "poracode_discover",
    "poracode_read",
    "poracode_run",
    "list_devices",
    "open_device",
    "screenshot_device",
    "inspect_device",
    "control_device",
    "list_schedules",
    "create_schedule",
    "update_schedule",
    "run_schedule",
    "delete_schedule",
    "list_schedule_runs",
    "list_schedule_run_inbox",
    "mark_schedule_run_read",
    "mark_schedule_run_unread",
    "archive_schedule_run",
    "restore_schedule_run",
    "cancel_schedule_run",
    "pr_watch",
    "get_current_thread",
    "list_threads",
    "get_thread",
    "read_thread",
    "read_thread_history",
    "create_thread",
    "fork_thread",
    "delete_thread",
    "delete_worktree_group",
    "move_thread_to_worktree",
    "handoff_thread",
    "thread_transfer",
    "send_to_thread",
    "interrupt_thread",
    "stop_thread",
    "wait_for_thread",
    "update_thread",
    "open_thread",
    "list_terminals",
    "read_terminal",
    "link_thread_pr",
    "unlink_thread_pr",
    "steer_thread",
    "stage_thread_input",
    "rollback_thread",
    "thread_follow_ups",
    "thread_goal",
    "reopen_thread",
    "list_thread_checkpoints",
    "restore_thread_checkpoint",
    "thread_background_tasks",
    "thread_session_actions",
    "thread_context",
    "list_importable_sessions",
    "import_session",
    "manage_terminal",
    "project_action",
    "list_projects",
    "get_project",
    "create_project",
    "update_project",
    "create_project_directory",
    "clone_project",
    "relocate_project",
    "remove_project",
    "reorder_project",
    "reorder_thread",
    "set_project_draft_config",
    "get_project_notes",
    "update_project_notes",
    "list_workspaces",
    "create_workspace",
    "update_workspace",
    "remove_workspace",
    "get_settings",
    "update_settings",
    "get_usage",
    "search",
    "get_app_info",
    "notify_user",
    "check_for_update",
    "list_local_ports",
    "open_local_port",
    "close_local_port",
    "list_project_files",
    "read_project_file",
    "git_file_content",
    "find_files",
    "manage_project_file",
    "list_installed_agents",
    "manage_model_providers",
    "manage_provider_credentials",
    "manage_provider_plugins",
    "manage_provider_auth",
    "manage_provider_hooks",
    "manage_provider_installation",
    "manage_provider_profiles",
    "git_log",
    "git_range_diff",
    "list_repositories",
    "add_repository",
    "git_status",
    "git_diff",
    "git_stage",
    "git_commit",
    "git_discard",
    "git_repository",
    "git_branch",
    "git_sync",
    "list_worktrees",
    "create_worktree",
    "remove_worktree",
    "merge_worktree",
    "generate_commit_message",
    "generate_pr_summary",
    "gh_attach_pr_files",
    "gh_list_prs",
    "gh_get_pr",
    "gh_create_pr",
    "gh_pr_comment",
    "gh_merge_pr",
    "gh_update_pr",
    "github_actions",
    "review_list_prs",
    "review_get_pr",
    "review_create_pr",
    "review_attach_pr_files",
    "review_comment",
    "review_merge_pr",
    "review_update_pr",
    "review_repository",
    "review_threads",
    "review_submit",
    "review_edit",
    "review_manage",
    "list_mcp_servers",
    "probe_mcp_server",
    "add_mcp_server",
    "update_mcp_server",
    "remove_mcp_server",
    "move_mcp_server",
    "authenticate_mcp_server",
    "discover_mcp_servers",
    "import_mcp_server",
    "list_plugins",
    "configure_plugin",
    "manage_plugin_accounts",
    "list_plugin_catalogs",
    "manage_plugin_catalog",
    "inspect_plugin_package",
    "install_plugin",
    "remove_plugin_package",
    "list_skills",
    "read_skill",
    "set_skill_enabled",
    "list_skill_marketplace",
    "install_marketplace_skill",
    "import_skill",
    "remove_skill",
    "search_memory",
    "manage_memory",
    "manage_experiment",
  ],
} as const satisfies Record<BuiltInMcpServerId, readonly string[]>;

export const BUILT_IN_MCP_SERVER_TOOL_COUNTS: Record<BuiltInMcpServerId, number> = {
  browser: BUILT_IN_MCP_SERVER_TOOL_NAMES.browser.length,
  crossagents: BUILT_IN_MCP_SERVER_TOOL_NAMES.crossagents.length,
  chrome: BUILT_IN_MCP_SERVER_TOOL_NAMES.chrome.length,
  "computer-use": BUILT_IN_MCP_SERVER_TOOL_NAMES["computer-use"].length,
  "app-controls": BUILT_IN_MCP_SERVER_TOOL_NAMES["app-controls"].length,
};

const RESERVED_MCP_SERVER_NAMES = new Set(
  Object.values(BUILT_IN_MCP_SERVER_NAMES).map((name) => name.toLowerCase()),
);

export function isReservedMcpServerName(name: string): boolean {
  return RESERVED_MCP_SERVER_NAMES.has(name.trim().toLowerCase());
}

export const MCP_SERVER_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/u;

export function isValidMcpServerName(name: string): boolean {
  return MCP_SERVER_NAME_PATTERN.test(name) && !isReservedMcpServerName(name);
}

export function isValidMcpServerUrl(value: string): boolean {
  try {
    const url = new URL(value.trim());
    return (
      (url.protocol === "http:" || url.protocol === "https:") &&
      url.username === "" &&
      url.password === "" &&
      url.hash === ""
    );
  } catch {
    return false;
  }
}

export const mcpStdioTransportSchema = z.object({
  type: z.literal("stdio"),
  command: z.string().min(1),
  args: z.array(z.string()).default([]),
  env: z.record(z.string(), z.string()).default({}),
  cwd: z.string().min(1).optional(),
});
export type McpStdioTransport = z.infer<typeof mcpStdioTransportSchema>;

export const mcpHttpTransportSchema = z.object({
  type: z.literal("http"),
  url: z.string().refine(isValidMcpServerUrl),
  headers: z.record(z.string(), z.string()).default({}),
});
export type McpHttpTransport = z.infer<typeof mcpHttpTransportSchema>;

export const mcpSseTransportSchema = z.object({
  type: z.literal("sse"),
  url: z.string().refine(isValidMcpServerUrl),
  headers: z.record(z.string(), z.string()).default({}),
});
export type McpSseTransport = z.infer<typeof mcpSseTransportSchema>;

export const mcpTransportSchema = z.discriminatedUnion("type", [
  mcpStdioTransportSchema,
  mcpHttpTransportSchema,
  mcpSseTransportSchema,
]);
export type McpTransport = z.infer<typeof mcpTransportSchema>;
export type McpTransportKind = McpTransport["type"];

export const mcpExternalSourceScopeSchema = z.enum(["user", "wsl-user", "workspace"]);
export type McpExternalSourceScope = z.infer<typeof mcpExternalSourceScopeSchema>;

export const discoverExternalMcpServersPayloadSchema = z.discriminatedUnion("sourceScope", [
  z.object({ sourceScope: z.literal("user") }).strict(),
  z
    .object({
      sourceScope: z.literal("wsl-user"),
      distro: z.string().min(1),
    })
    .strict(),
  z
    .object({
      sourceScope: z.literal("workspace"),
      projectLocation: projectLocationSchema,
    })
    .strict(),
]);
export type DiscoverExternalMcpServersPayload = z.infer<
  typeof discoverExternalMcpServersPayloadSchema
>;

export const mcpExternalUnsupportedReasonSchema = z.enum([
  "authentication",
  "tool-restrictions",
  "sensitive-values",
]);
export type McpExternalUnsupportedReason = z.infer<typeof mcpExternalUnsupportedReasonSchema>;

/** Canonical import candidate. Reserved built-in names remain visible for UI conflict handling. */
export const mcpExternalServerCandidateSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1).regex(MCP_SERVER_NAME_PATTERN),
  enabled: z.boolean(),
  timeoutMs: z.number().int().positive(),
  transport: mcpTransportSchema,
  unsupportedReason: mcpExternalUnsupportedReasonSchema.optional(),
});
export type McpExternalServerCandidate = z.infer<typeof mcpExternalServerCandidateSchema>;

export const mcpExternalServerGroupSchema = z.object({
  providerId: z.string().min(1),
  providerLabel: z.string().min(1),
  sourcePath: z.string().min(1),
  servers: z.array(mcpExternalServerCandidateSchema),
});
export type McpExternalServerGroup = z.infer<typeof mcpExternalServerGroupSchema>;

export const discoverExternalMcpServersResultSchema = z.object({
  groups: z.array(mcpExternalServerGroupSchema),
});
export type DiscoverExternalMcpServersResult = z.infer<
  typeof discoverExternalMcpServersResultSchema
>;

/** Canonical provider-agnostic custom MCP server managed by Poracode. */
export const mcpServerSchema = z
  .object({
    id: z.string().min(1),
    name: z.string().min(1).regex(MCP_SERVER_NAME_PATTERN),
    description: z.string().default(""),
    enabled: z.boolean().default(true),
    timeoutMs: z.number().int().positive().default(DEFAULT_MCP_SERVER_TIMEOUT_MS),
    disabledTools: z.array(z.string().min(1)).optional(),
    transport: mcpTransportSchema,
  })
  .refine((server) => !isReservedMcpServerName(server.name), {
    path: ["name"],
    message: "MCP server name is reserved by a built-in server",
  });
export type McpServer = z.infer<typeof mcpServerSchema>;

/**
 * Provider-neutral MCP descriptor after launch-time resolution. Built-in
 * owners and user configuration both project into this shape before an agent
 * adapter sees them.
 */
export type ResolvedMcpServer = Omit<McpServer, "description" | "enabled"> & {
  approvalMode?: "approve";
  /**
   * Poracode-served endpoint behind this server. Its host applies the
   * server's tool policy (disabled tools, model visibility, timeouts), so a
   * stdio relay to it only converts transport: an agent that negotiates HTTP
   * MCP may connect here instead of spawning a relay process. Consumers that
   * ignore it keep using `transport`.
   */
  directTransport?: McpHttpTransport;
};

export const mcpServerListSchema = z.array(mcpServerSchema).default([]);

/**
 * OAuth 2.1 flow for user-configured HTTP/SSE MCP servers. The supervisor owns
 * the loopback redirect listener and the sealed token store; the renderer only
 * ever sees the authorization URL and status flags — never tokens.
 */
const mcpOauthOwnerSchema = z.object({ projectLocation: projectLocationSchema.optional() });

export const mcpOauthBeginPayloadSchema = mcpOauthOwnerSchema.extend({ server: mcpServerSchema });
export type McpOauthBeginPayload = z.infer<typeof mcpOauthBeginPayloadSchema>;

export const mcpOauthBeginResultSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("authorized") }),
  z.object({
    status: z.literal("redirect"),
    flowId: z.string().min(1),
    authorizationUrl: z.string().min(1),
  }),
  z.object({ status: z.literal("error"), message: z.string().min(1) }),
]);
export type McpOauthBeginResult = z.infer<typeof mcpOauthBeginResultSchema>;

export const mcpOauthWaitPayloadSchema = mcpOauthOwnerSchema.extend({
  flowId: z.string().min(1),
  callback: z
    .object({
      url: z.string().min(1).max(8192),
      serverUrl: z.string().min(1),
    })
    .optional(),
});
export type McpOauthWaitPayload = z.infer<typeof mcpOauthWaitPayloadSchema>;

export const mcpOauthWaitResultSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("authorized") }),
  z.object({ status: z.literal("error"), message: z.string().min(1) }),
]);
export type McpOauthWaitResult = z.infer<typeof mcpOauthWaitResultSchema>;

export const mcpOauthClearPayloadSchema = mcpOauthOwnerSchema.extend({ url: z.string().min(1) });
export type McpOauthClearPayload = z.infer<typeof mcpOauthClearPayloadSchema>;

export const mcpOauthStatusPayloadSchema = mcpOauthOwnerSchema;
export type McpOauthStatusPayload = z.infer<typeof mcpOauthStatusPayloadSchema>;

export const mcpOauthStatusResultSchema = z.object({
  authenticatedUrls: z.array(z.string()),
});
export type McpOauthStatusResult = z.infer<typeof mcpOauthStatusResultSchema>;

/**
 * Re-resolve and apply the MCP set of a provider's live sessions after its
 * provider-level MCP settings changed (`mcpConfigSource: "agentSettings"`).
 * Sessions without a live update hook pick the new set up on next launch.
 */
export const reloadAgentMcpServersPayloadSchema = z.object({
  agentKind: agentKindSchema,
});
export type ReloadAgentMcpServersPayload = z.infer<typeof reloadAgentMcpServersPayloadSchema>;

export const mcpProbePayloadSchema = z.object({
  server: mcpServerSchema,
  /**
   * Present for a workspace-scoped probe. WSL locations are executed inside
   * the named distro so the result matches the provider's runtime.
   */
  projectLocation: projectLocationSchema.optional(),
});
export type McpProbePayload = z.infer<typeof mcpProbePayloadSchema>;

export const mcpProbeEnvironmentSchema = z.object({
  runtime: z.enum(["host", "wsl"]),
  projectScoped: z.boolean(),
});
export type McpProbeEnvironment = z.infer<typeof mcpProbeEnvironmentSchema>;

export const mcpProbeErrorCodeSchema = z.enum([
  "auth-required",
  "timeout",
  "command-not-found",
  "connection-failed",
  "protocol-error",
  "invalid-config",
  "probe-unavailable",
]);
export type McpProbeErrorCode = z.infer<typeof mcpProbeErrorCodeSchema>;

export const mcpProbeErrorSchema = z.object({
  code: mcpProbeErrorCodeSchema,
  /** Safe summary only; transport errors, command lines, headers, and env are never returned. */
  message: z.string().min(1),
  authScheme: z.enum(["oauth", "bearer", "other", "unknown"]).optional(),
});
export type McpProbeError = z.infer<typeof mcpProbeErrorSchema>;

const mcpProbeResultBaseSchema = z.object({
  latencyMs: z.number().int().nonnegative(),
  environment: mcpProbeEnvironmentSchema,
});

export const mcpProbeResultSchema = z.discriminatedUnion("status", [
  mcpProbeResultBaseSchema.extend({
    status: z.literal("available"),
    toolCount: z.number().int().nonnegative(),
    tools: z.array(z.string().min(1)).optional(),
    serverInfo: z
      .object({
        name: z.string().min(1).optional(),
        version: z.string().min(1).optional(),
      })
      .optional(),
  }),
  mcpProbeResultBaseSchema.extend({
    status: z.literal("auth-required"),
    toolCount: z.literal(0),
    error: mcpProbeErrorSchema.extend({ code: z.literal("auth-required") }),
  }),
  mcpProbeResultBaseSchema.extend({
    status: z.literal("unavailable"),
    toolCount: z.literal(0),
    error: mcpProbeErrorSchema,
  }),
]);
export type McpProbeResult = z.infer<typeof mcpProbeResultSchema>;

/**
 * Merge global and project servers by provider-visible name. Project entries
 * override global entries case-insensitively, including disabled entries.
 */
export function mergeMcpServers(
  globalServers: readonly McpServer[],
  projectServers: readonly McpServer[],
): McpServer[] {
  const merged = new Map<string, McpServer>();
  for (const server of globalServers) merged.set(server.name.toLowerCase(), server);
  for (const server of projectServers) merged.set(server.name.toLowerCase(), server);
  return [...merged.values()];
}

/** Filter to custom servers that should be projected into a new launch. */
export function resolveEnabledMcpServers(servers: readonly McpServer[]): McpServer[] {
  return servers.filter((server) => server.enabled && !isReservedMcpServerName(server.name));
}

export const builtInMcpServerDisabledSchema = z
  .partialRecord(z.enum(BUILT_IN_MCP_SERVER_IDS), z.boolean())
  .default({});
export type BuiltInMcpServerDisabled = z.infer<typeof builtInMcpServerDisabledSchema>;

/** Old settings stay readable; Poracode's always-on server ignores saved disables. */
export function normalizeBuiltInMcpServerDisabled(
  disabled: BuiltInMcpServerDisabled,
): BuiltInMcpServerDisabled {
  const normalized = { ...disabled };
  delete normalized["app-controls"];
  return normalized;
}

/** Standing new-thread defaults, with draft mentions and client-inherent tools applied. */
export function resolveNewThreadMcpConfig(
  settings: {
    enabledMcpServers: Record<string, boolean>;
    disabledBuiltInMcpServers: BuiltInMcpServerDisabled;
  },
  capabilities: Pick<AgentCapability, "mcpScope">,
  presentationMode: ThreadPresentationMode,
  location: ProjectLocation,
  mentions: Partial<Record<BuiltInMcpServerId, boolean>> = {},
  implicitMcpServers: readonly BuiltInMcpServerId[] = [],
): Partial<Pick<ThreadConfig, "browserMcp" | "crossagentMcp" | "chromeMcp" | "computerUse">> {
  const scope = resolveComposerMcpScope(capabilities.mcpScope, presentationMode);
  const enabled = (id: BuiltInMcpServerId, available = true) =>
    settings.disabledBuiltInMcpServers[id] !== true &&
    (mentions[id] === true ||
      ((implicitMcpServers.includes(id) || settings.enabledMcpServers[id] === true) &&
        scope !== "none" &&
        available));
  return {
    ...(enabled("browser") ? { browserMcp: true } : {}),
    ...(enabled("crossagents") ? { crossagentMcp: true } : {}),
    ...(enabled("chrome", location.kind !== "wsl") ? { chromeMcp: true } : {}),
    ...(enabled("computer-use", location.kind !== "wsl") ? { computerUse: true } : {}),
  };
}

export const builtInMcpDisabledToolsSchema = z
  .partialRecord(z.enum(BUILT_IN_MCP_SERVER_IDS), z.array(z.string().min(1)))
  .default({});
export type BuiltInMcpDisabledTools = z.infer<typeof builtInMcpDisabledToolsSchema>;

/**
 * Normalize the previous Chrome catalogue at the settings load boundary; old
 * settings remain valid (`chrome_`-prefixed names are stripped and deduped).
 * This intentionally lives outside the Zod schema: the remote-v3 wire must
 * stay transform-free because native clients can only execute registered
 * portable transforms.
 */
export function normalizeBuiltInMcpDisabledTools(
  disabled: BuiltInMcpDisabledTools,
): BuiltInMcpDisabledTools {
  if (!disabled.chrome) return disabled;
  return {
    ...disabled,
    chrome: [...new Set(disabled.chrome.map((name) => name.replace(/^chrome_/, "")))],
  };
}

export function disabledBuiltInMcpServerIds(
  disabled: BuiltInMcpServerDisabled,
): BuiltInMcpServerId[] {
  const normalized = normalizeBuiltInMcpServerDisabled(disabled);
  return BUILT_IN_MCP_SERVER_IDS.filter((id) => normalized[id] === true);
}

/** Custom servers plus built-in disables resolved for a thread launch. */
export interface McpLaunchSnapshot {
  mcpServers: McpServer[];
  disabledBuiltInMcpServerIds: BuiltInMcpServerId[];
  disabledBuiltInMcpTools?: BuiltInMcpDisabledTools;
  /** Built-in MCPs contributed by enabled Agent Plugins for this launch. */
  pluginBuiltInMcpServerIds?: BuiltInMcpServerId[];
  /**
   * The project's Agent Plugin switches at launch. Applied beneath the thread's
   * own `config.pluginOverrides`, and re-read from the project on every launch.
   */
  projectPluginOverrides?: Record<string, boolean>;
}

/** Project-owned launch settings; both are absent for the Home project. */
export interface McpLaunchProjectSettings {
  mcpServers?: readonly McpServer[] | undefined;
  pluginOverrides?: Readonly<Record<string, boolean>> | undefined;
}

export function emptyMcpLaunchSnapshot(): McpLaunchSnapshot {
  return { mcpServers: [], disabledBuiltInMcpServerIds: [], disabledBuiltInMcpTools: {} };
}

/**
 * Authoritative merge of global settings and project settings into the
 * launch-time MCP snapshot attached to `StartThreadPayload`.
 */
export function resolveMcpLaunchSnapshot(
  settings: {
    mcpServers: readonly McpServer[];
    disabledBuiltInMcpServers: BuiltInMcpServerDisabled;
    disabledBuiltInMcpTools: BuiltInMcpDisabledTools;
  },
  project: McpLaunchProjectSettings | null | undefined = undefined,
  overrides: Record<string, boolean> = {},
): McpLaunchSnapshot {
  const projectPluginOverrides = nonEmptyPluginOverrides(project?.pluginOverrides);
  return {
    mcpServers: resolveEnabledMcpServers(
      mergeMcpServers(settings.mcpServers, project?.mcpServers ?? []).map((server) =>
        Object.hasOwn(overrides, server.id)
          ? { ...server, enabled: overrides[server.id]! }
          : server,
      ),
    ),
    disabledBuiltInMcpServerIds: disabledBuiltInMcpServerIds(settings.disabledBuiltInMcpServers),
    disabledBuiltInMcpTools: settings.disabledBuiltInMcpTools,
    // Always set, so a host spreading this over a client payload replaces any
    // client-supplied project switches instead of letting a stale map survive.
    projectPluginOverrides: projectPluginOverrides ?? {},
  };
}

/** Effective per-launch plugin switches: the thread's own choices win over the project's. */
export function resolveLaunchPluginOverrides(
  projectPluginOverrides: Readonly<Record<string, boolean>> | undefined,
  threadPluginOverrides: Readonly<Record<string, boolean>> | undefined,
): Record<string, boolean> | undefined {
  return nonEmptyPluginOverrides({ ...projectPluginOverrides, ...threadPluginOverrides });
}
