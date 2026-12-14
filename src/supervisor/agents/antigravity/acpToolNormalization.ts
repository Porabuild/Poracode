/**
 * Normalize built-in `agy acp` (1.5.x) tool call notifications at the
 * Antigravity provider boundary so the shared provider-agnostic ACP mapper
 * classifies and renders them accurately:
 *
 * - Windows drive paths emitted as `/E:/...` in `locations`, diff `content`,
 *   and `title` are normalized to `E:/...`.
 * - PascalCase `rawInput` fields (`Path`, `CommandLine`, `Content`, `Target`,
 *   `Replacement`, `Edits`, `Query`) are mirrored to canonical keys when absent.
 * - `run_command` incremental and terminal `rawOutput.exit_code` / `output` are
 *   normalized and attached via `withAcpCommandStatus`.
 * - `search_web` is promoted to `kind: "search"` without overwriting an
 *   opening search query on bare follow-up updates.
 * - Built-in MCP tools (`mcp_browser_*`, `mcp_chrome_*`, `mcp_computer_use_*`,
 *   `mcp_crossagents_*`, `mcp_poracode_*`) receive canonical `mcp__<server>__<tool>`
 *   names via `PORACODE_ACP_TOOL_NAME_META_KEY` and drop the `"Run "` prefix.
 * - Planner `call_mcp_tool` invocations (`{ ServerName, ToolName, Arguments }`,
 *   titled `"MCP Tool <tool>"`) receive the same canonical
 *   `mcp__<server>__<tool>` name, `"other"` kind, and unwrapped arguments so
 *   they are not misclassified as shell commands.
 * - Generic `"other"` tools titled `"Run <tool>"` drop the `"Run "` prefix so
 *   shared classification does not misclassify them as `command_execution`.
 * - Orchestrator's internal `exit_plan_mode` and `enter_plan_mode` phase-handoff
 *   tools are remapped to canonical `plan_handoff` (`"Plan handoff"`) and
 *   `plan_review` (`"Plan review"`) tool calls so they stay collapsed inside
 *   activity groups and never collide with Poracode's cross-provider plan
 *   approval (`PlanProposal`) or ACP plan-mode tracking (`AcpPlanModeToolTracker`).
 */

import type { SessionNotification } from "@agentclientprotocol/sdk/unstable";
import { withAcpCommandStatus } from "../acp/canonicalMapping/commandStatus";
import { normalizeToolText } from "../acp/canonicalMapping/contentExtraction";
import { PORACODE_ACP_TOOL_NAME_META_KEY } from "../acp/canonicalMapping/toolCallPayloads";
import { antigravityRunTitleFor, antigravityRunningTitleFor } from "./acpSubagents";
import { asRecord, readNonEmptyString } from "./acpSubagentTranscripts";

const WINDOWS_LEADING_SLASH_DRIVE_RE = /^\/([A-Za-z]:[\\/])/;
const FILE_TITLE_LEADING_SLASH_DRIVE_RE = /^(File\s+)\/([A-Za-z]:[\\/])/;
const BUILTIN_MCP_SERVER_PREFIXES = [
  "computer_use",
  "crossagents",
  "poracode",
  "browser",
  "chrome",
] as const;
const SEARCH_WEB_RUN_TITLE = antigravityRunTitleFor("search_web").toLowerCase();

interface OrchestratorPhaseToolRemap {
  rawName: string;
  pascalName: string;
  canonicalName: string;
  title: string;
  titles: ReadonlySet<string>;
}

const ORCHESTRATOR_PHASE_TOOL_REMAPS: readonly OrchestratorPhaseToolRemap[] = (
  [
    ["exit_plan_mode", "ExitPlanMode", "plan_handoff", "Plan handoff"],
    ["enter_plan_mode", "EnterPlanMode", "plan_review", "Plan review"],
  ] as const
).map(([rawName, pascalName, canonicalName, title]) => {
  const runTitle = antigravityRunTitleFor(rawName).toLowerCase();
  return {
    rawName,
    pascalName: pascalName.toLowerCase(),
    canonicalName,
    title,
    titles: new Set([
      rawName,
      pascalName.toLowerCase(),
      runTitle,
      `${runTitle}?`,
      antigravityRunningTitleFor(rawName).toLowerCase(),
    ]),
  };
});

function resolveOrchestratorPhaseToolRemap(
  lowerName: string | undefined,
  title: string | null | undefined,
  lowerKind: string | undefined,
): OrchestratorPhaseToolRemap | undefined {
  const normalizedTitle = normalizeToolText(title)?.toLowerCase();
  return ORCHESTRATOR_PHASE_TOOL_REMAPS.find(
    (entry) =>
      lowerName === entry.rawName ||
      lowerName === entry.pascalName ||
      lowerKind === entry.rawName ||
      (normalizedTitle !== undefined && entry.titles.has(normalizedTitle)),
  );
}

interface RawToolUpdate {
  sessionUpdate?: string;
  toolCallId?: string;
  name?: string | null;
  title?: string | null;
  kind?: string | null;
  rawInput?: unknown;
  rawOutput?: unknown;
  content?: unknown;
  locations?: unknown;
  _meta?: unknown;
}

/** Strip a URI-style leading slash from a Windows drive path (`/E:/foo` → `E:/foo`). */
export function normalizeAntigravityWindowsPath(path: string): string {
  return path.replace(WINDOWS_LEADING_SLASH_DRIVE_RE, "$1");
}

function normalizeTitlePath(title: string): string {
  return title.replace(FILE_TITLE_LEADING_SLASH_DRIVE_RE, "$1$2");
}

function normalizeArrayEntryPaths(
  entries: unknown,
  match: (entry: Record<string, unknown>) => boolean,
): { changed: boolean; value: unknown } {
  if (!Array.isArray(entries)) return { changed: false, value: entries };
  let changed = false;
  const next = entries.map((entry) => {
    const record = asRecord(entry);
    if (!record || !match(record) || typeof record.path !== "string") return entry;
    const normalized = normalizeAntigravityWindowsPath(record.path);
    if (normalized === record.path) return entry;
    changed = true;
    return { ...record, path: normalized };
  });
  return { changed, value: changed ? next : entries };
}

function canonicalMcpToolName(name: string): string | undefined {
  const lower = name.toLowerCase();
  for (const server of BUILTIN_MCP_SERVER_PREFIXES) {
    const prefix = `mcp_${server}_`;
    if (lower.startsWith(prefix) && name.length > prefix.length) {
      return `mcp__${server}__${name.slice(prefix.length)}`;
    }
  }
  return undefined;
}

interface AntigravityMcpInvocation {
  server: string;
  tool: string;
  hasArguments: boolean;
  argumentsValue: unknown;
}

function readMcpInvocation(
  rawInput: Record<string, unknown> | undefined,
): AntigravityMcpInvocation | undefined {
  if (!rawInput) return undefined;
  const server =
    readNonEmptyString(rawInput, "ServerName") ??
    readNonEmptyString(rawInput, "serverName") ??
    readNonEmptyString(rawInput, "server_name");
  const tool =
    readNonEmptyString(rawInput, "ToolName") ??
    readNonEmptyString(rawInput, "toolName") ??
    readNonEmptyString(rawInput, "tool_name");
  if (!server || !tool) return undefined;
  const hasArguments = Object.hasOwn(rawInput, "Arguments") || Object.hasOwn(rawInput, "arguments");
  return {
    server,
    tool,
    hasArguments,
    argumentsValue: rawInput.Arguments ?? rawInput.arguments,
  };
}

function readRawExitCode(rawOutput: unknown): number | undefined {
  const record = asRecord(rawOutput);
  if (!record) return undefined;
  const code = record.exit_code ?? record.exitCode;
  return typeof code === "number" && Number.isSafeInteger(code) ? code : undefined;
}

function normalizeRawInput(rawInput: Record<string, unknown>): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  const pascalPath = readNonEmptyString(rawInput, "Path");
  if (pascalPath && !readNonEmptyString(rawInput, "path")) {
    patch.path = normalizeAntigravityWindowsPath(pascalPath);
  }
  const commandLine = readNonEmptyString(rawInput, "CommandLine");
  if (commandLine && !readNonEmptyString(rawInput, "command")) {
    patch.command = commandLine;
  }
  if (typeof rawInput.Content === "string" && rawInput.content === undefined) {
    patch.content = rawInput.Content;
  }
  if (typeof rawInput.Target === "string" && rawInput.oldString === undefined) {
    patch.oldString = rawInput.Target;
  }
  if (typeof rawInput.Replacement === "string" && rawInput.newString === undefined) {
    patch.newString = rawInput.Replacement;
  }
  if (Array.isArray(rawInput.Edits) && rawInput.edits === undefined) {
    const edits = rawInput.Edits.flatMap((entry) => {
      const record = asRecord(entry);
      if (!record) return [];
      const oldText =
        typeof record.Target === "string"
          ? record.Target
          : typeof record.oldText === "string"
            ? record.oldText
            : undefined;
      const newText =
        typeof record.Replacement === "string"
          ? record.Replacement
          : typeof record.newText === "string"
            ? record.newText
            : undefined;
      return oldText !== undefined || newText !== undefined
        ? [
            {
              ...(oldText !== undefined ? { oldText } : {}),
              ...(newText !== undefined ? { newText } : {}),
            },
          ]
        : [];
    });
    if (edits.length > 0) {
      patch.edits = edits;
    }
  }
  const pascalQuery = readNonEmptyString(rawInput, "Query");
  if (pascalQuery && !readNonEmptyString(rawInput, "query")) {
    patch.query = pascalQuery;
  }
  return Object.keys(patch).length > 0 ? { ...rawInput, ...patch } : rawInput;
}

function normalizeCommandRawOutput(rawOutput: unknown): unknown {
  const record = asRecord(rawOutput);
  if (!record || typeof record.output !== "string") return rawOutput;
  const onlyCommandKeys = Object.keys(record).every(
    (key) => key === "output" || key === "exit_code" || key === "exitCode",
  );
  if (onlyCommandKeys) {
    return record.output;
  }
  if (record.text === undefined) {
    return { ...record, text: record.output };
  }
  return rawOutput;
}

export function transformAntigravityToolCall(
  notification: SessionNotification,
): SessionNotification {
  const raw = notification.update as RawToolUpdate | undefined;
  if (!raw || (raw.sessionUpdate !== "tool_call" && raw.sessionUpdate !== "tool_call_update")) {
    return notification;
  }

  const toolName = normalizeToolText(raw.name);
  const lowerName = toolName?.toLowerCase();
  const kind = normalizeToolText(raw.kind);
  const lowerKind = kind?.toLowerCase();
  let title: string | null | undefined =
    typeof raw.title === "string" ? normalizeTitlePath(raw.title) : raw.title;
  let nextName = raw.name;
  let nextKind = raw.kind;
  let canonicalName: string | undefined;

  const locationsResult = normalizeArrayEntryPaths(raw.locations, () => true);
  const contentResult = normalizeArrayEntryPaths(raw.content, (entry) => entry.type === "diff");
  const rawInput = asRecord(raw.rawInput);
  let nextRawInput = rawInput ? normalizeRawInput(rawInput) : raw.rawInput;
  const summary = rawInput ? readNonEmptyString(rawInput, "toolSummary") : undefined;
  const phaseToolRemap = resolveOrchestratorPhaseToolRemap(lowerName, title, lowerKind);
  const isMcpWrapper =
    lowerName === "call_mcp_tool" ||
    (rawInput
      ? readNonEmptyString(rawInput, "_toolName")?.toLowerCase() === "call_mcp_tool"
      : false) ||
    (typeof title === "string" && /^MCP Tool\s+\S+/i.test(title.trim()));
  const mcpInvocation = isMcpWrapper ? readMcpInvocation(rawInput) : undefined;

  if (phaseToolRemap) {
    canonicalName = phaseToolRemap.canonicalName;
    title = phaseToolRemap.title;
    nextKind = "other";
    if (raw.name !== undefined) {
      nextName = phaseToolRemap.canonicalName;
    }
  } else if (mcpInvocation) {
    canonicalName = `mcp__${mcpInvocation.server}__${mcpInvocation.tool}`;
    title = summary ?? normalizeToolText(title) ?? canonicalName;
    nextKind = "other";
    if (mcpInvocation.hasArguments) {
      nextRawInput = mcpInvocation.argumentsValue ?? {};
    } else if (raw.sessionUpdate === "tool_call") {
      nextRawInput = {};
    } else {
      nextRawInput = undefined;
    }
  } else if (lowerName === "search_web") {
    nextKind = "search";
    const query = rawInput
      ? (readNonEmptyString(rawInput, "query") ?? readNonEmptyString(rawInput, "Query"))
      : undefined;
    if (query) {
      title = `Web search: ${query}`;
    } else if (raw.sessionUpdate === "tool_call") {
      title = "Web search";
    } else if (
      typeof title === "string" &&
      (title.trim().toLowerCase() === SEARCH_WEB_RUN_TITLE ||
        title.trim().toLowerCase() === "search_web")
    ) {
      title = undefined;
    }
  } else if (toolName && lowerName) {
    const mcpName = canonicalMcpToolName(toolName);
    if (mcpName) {
      canonicalName = mcpName;
      nextKind = "other";
      if (summary) {
        title = summary;
      } else if (typeof title === "string" && /^Run\s+/i.test(title)) {
        title = mcpName;
      }
    } else if (
      lowerName !== "invoke_subagent" &&
      (lowerKind === "other" || lowerKind === undefined) &&
      typeof title === "string" &&
      title.trim().toLowerCase() === antigravityRunTitleFor(lowerName).toLowerCase()
    ) {
      // Strip `"Run "` so shared `classifyToolCallItemType` does not misclassify
      // non-shell tools as `command_execution`.
      canonicalName = toolName;
      title = summary ?? toolName;
    }
  }
  if (!canonicalName && typeof title === "string") {
    const mcpToolTitle = /^MCP Tool\s+(.+)$/i.exec(title.trim());
    if (mcpToolTitle) {
      nextKind = "other";
      const safeTool = mcpToolTitle[1]!.replace(/[^A-Za-z0-9_]+/g, "_") || "tool";
      title = `mcp__mcp__${safeTool}`;
    }
  }

  const resolvedKind = normalizeToolText(nextKind)?.toLowerCase();
  const isCommandUpdate =
    !phaseToolRemap &&
    resolvedKind !== "other" &&
    (lowerKind === "execute" ||
      lowerName === "run_command" ||
      (raw.sessionUpdate === "tool_call_update" &&
        lowerKind === undefined &&
        lowerName === undefined));
  const exitCode = isCommandUpdate ? readRawExitCode(raw.rawOutput) : undefined;
  const nextRawOutput = isCommandUpdate ? normalizeCommandRawOutput(raw.rawOutput) : raw.rawOutput;

  const titleChanged = title !== raw.title;
  const nameChanged = nextName !== raw.name;
  const kindChanged = nextKind !== raw.kind;
  const rawInputChanged = nextRawInput !== raw.rawInput;
  const rawOutputChanged = nextRawOutput !== raw.rawOutput;
  const metaChanged = canonicalName !== undefined;

  let result = notification;
  if (
    titleChanged ||
    nameChanged ||
    kindChanged ||
    rawInputChanged ||
    rawOutputChanged ||
    locationsResult.changed ||
    contentResult.changed ||
    metaChanged
  ) {
    const existingMeta = asRecord(raw._meta) ?? {};
    const nextUpdate: Record<string, unknown> = { ...notification.update };
    if (titleChanged) {
      if (title === undefined) {
        delete nextUpdate.title;
      } else {
        nextUpdate.title = title;
      }
    }
    if (nameChanged) nextUpdate.name = nextName;
    if (kindChanged) nextUpdate.kind = nextKind;
    if (rawInputChanged) {
      if (nextRawInput === undefined) {
        delete nextUpdate.rawInput;
      } else {
        nextUpdate.rawInput = nextRawInput;
      }
    }
    if (rawOutputChanged) nextUpdate.rawOutput = nextRawOutput;
    if (locationsResult.changed) nextUpdate.locations = locationsResult.value;
    if (contentResult.changed) nextUpdate.content = contentResult.value;
    if (metaChanged) {
      nextUpdate._meta = { ...existingMeta, [PORACODE_ACP_TOOL_NAME_META_KEY]: canonicalName };
    }
    result = {
      ...notification,
      update: nextUpdate as SessionNotification["update"],
    };
  }

  if (exitCode !== undefined) {
    result = withAcpCommandStatus(result, { exitCode });
  }

  return result;
}
