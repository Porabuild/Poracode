import { isImageFileReadPayload } from "@/shared/inlineImagePayload";
import { ImageIcon, type LucideIcon } from "lucide-react";
import type {
  CommandExecutionPayload,
  FileChangePayload,
  ToolCallPayload,
} from "@/shared/contracts";
import type { RuntimeChatItem } from "@/renderer/state/slices/runtimeEventSlice";
import {
  getRuntimeItemPayload,
  getToolLikePayload,
  isToolLikeItem,
} from "@/shared/runtimeItemVisibility";
import { isPlanToolName, isPlanToolPayload, parseMcpName } from "@/shared/toolCallClassification";
import { extractAcpDiffSummary, readAcpStringField } from "./acpToolPayload";
import { commandPayloadDisplay } from "./commandActionsDisplay";
import { isContextCompactionToolCall } from "./contextCompactionToolCall";
import { isPlanProposalToolCall } from "./planProposalToolCall";
import {
  CATEGORY_META,
  categorizePersistedToolSummary,
  categoryFromSummaryLabel,
  SUMMARY_CATEGORY_LABELS,
  type CategoryMeta,
  type GroupCategory,
} from "./toolActivityCategories";
import { deriveToolDisplay, isDelegatedAgentTool } from "./toolDisplay";

export {
  CATEGORY_META,
  SUMMARY_CATEGORY_LABELS,
  categorizePersistedToolSummary,
  categoryFromSummaryLabel,
  type CategoryMeta,
  type GroupCategory,
};

export interface GroupSection {
  category: GroupCategory;
  count: number;
  label: string;
  Icon: LucideIcon;
  diffSummary?: NonNullable<FileChangePayload["diffSummary"]>;
  /**
   * At least one item in this category is still running. Detached background
   * commands outlive their turn (the collapsed header is then the only
   * surface), so the header must carry the running treatment.
   */
  hasRunning?: boolean;
}

export interface SameFileEditGroupSummary {
  count: number;
  path: string;
  diffSummary?: NonNullable<FileChangePayload["diffSummary"]>;
}

export function summarizeToolCalls(items: readonly RuntimeChatItem[]): GroupSection[] {
  const counts = new Map<GroupCategory, number>();
  const runningCategories = new Set<GroupCategory>();
  let editAdded = 0;
  let editRemoved = 0;
  let hasMissingEditDiffSummary = false;
  let onlyImageViews = true;
  for (const item of items) {
    const category = categorizeItem(item);
    counts.set(category, (counts.get(category) ?? 0) + 1);
    if (item.state !== "completed") runningCategories.add(category);
    if (category === "viewed" && !isImageView(item)) onlyImageViews = false;
    if (category !== "edited") continue;
    const diffSummary = readEditDiffSummary(item);
    if (!diffSummary) {
      hasMissingEditDiffSummary = true;
      continue;
    }
    editAdded += diffSummary.added;
    editRemoved += diffSummary.removed;
  }
  return [...counts.entries()]
    .sort(
      ([aCat, aCount], [bCat, bCount]) =>
        bCount - aCount || CATEGORY_META[aCat].priority - CATEGORY_META[bCat].priority,
    )
    .map(([category, count]) => {
      const meta = CATEGORY_META[category];
      return {
        category,
        count,
        label: count === 1 ? meta.singular : meta.plural,
        Icon: category === "viewed" && onlyImageViews ? ImageIcon : meta.Icon,
        ...(category === "edited" && !hasMissingEditDiffSummary
          ? { diffSummary: { added: editAdded, removed: editRemoved } }
          : {}),
        ...(runningCategories.has(category) ? { hasRunning: true } : {}),
      };
    });
}

function isImageView(item: RuntimeChatItem): boolean {
  return (
    item.type === "image_view" ||
    (isToolLikeItem(item) && isImageFileReadPayload(getToolLikePayload(item)))
  );
}

export type EditToolGroupAnalysis = {
  /** Every non-thought item is an edit (live tail should stay collapsed). */
  editOnly: boolean;
  /**
   * Compact "N edits: path" summary when all edits in the group share one
   * path. Thoughts are transparent glue; any other tool call disables it.
   */
  sameFile: SameFileEditGroupSummary | null;
};

/**
 * One pass over a tool-call group: classify edit-only vs mixed, and detect the
 * same-file multi-edit case used for the compact path header.
 */
export function analyzeEditToolGroup(items: readonly RuntimeChatItem[]): EditToolGroupAnalysis {
  let sharedPath: string | undefined;
  let editCount = 0;
  let added = 0;
  let removed = 0;
  let hasDiffSummary = false;
  let missingDiffSummary = false;
  let hasEdit = false;
  let sameFileOk = true;

  for (const item of items) {
    const category = categorizeItem(item);
    // Thoughts often interleave a multi-patch run; they are noise for both the
    // edit-only auto-expand rule and the same-file path header.
    if (category === "thought") continue;
    if (category !== "edited") {
      return { editOnly: false, sameFile: null };
    }
    hasEdit = true;
    if (!sameFileOk) continue;

    const path = readEditGroupPath(item);
    if (!path) {
      sameFileOk = false;
      continue;
    }
    if (sharedPath === undefined) {
      sharedPath = path;
    } else if (normalizeEditGroupPath(sharedPath) !== normalizeEditGroupPath(path)) {
      sameFileOk = false;
      continue;
    }

    editCount += 1;
    const diffSummary = readEditDiffSummary(item);
    if (diffSummary) {
      hasDiffSummary = true;
      added += diffSummary.added;
      removed += diffSummary.removed;
    } else {
      missingDiffSummary = true;
    }
  }

  if (!hasEdit) return { editOnly: false, sameFile: null };

  // Compact same-file treatment only once 2+ patches share a path.
  const sameFile =
    sameFileOk && sharedPath && editCount > 1
      ? {
          count: editCount,
          path: sharedPath,
          ...(hasDiffSummary && !missingDiffSummary ? { diffSummary: { added, removed } } : {}),
        }
      : null;

  return { editOnly: true, sameFile };
}

export type ToolGroupRowSegment =
  | { kind: "item"; item: RuntimeChatItem }
  | {
      kind: "same-file-edits";
      /** Contiguous run slice: the edits plus any thoughts absorbed between them. */
      items: readonly RuntimeChatItem[];
      summary: SameFileEditGroupSummary;
    };

/**
 * Split a tool-call group's items into render segments: strictly consecutive
 * edits of one file (2+) merge into a single "N edits: path" row. Thoughts
 * between two same-path edits are absorbed into the run (reasoning is glue,
 * not a run breaker), but any other tool call — or an edit to a different
 * file — ends the run, so those edits stay separate rows inside the group.
 */
export function segmentToolGroupRows(items: readonly RuntimeChatItem[]): ToolGroupRowSegment[] {
  const segments: ToolGroupRowSegment[] = [];
  let idx = 0;
  while (idx < items.length) {
    const item = items[idx]!;
    const path = categorizeItem(item) === "edited" ? readEditGroupPath(item) : undefined;
    if (!path) {
      segments.push({ kind: "item", item });
      idx += 1;
      continue;
    }

    const normalizedPath = normalizeEditGroupPath(path);
    const run: RuntimeChatItem[] = [item];
    let editCount = 1;
    // Thoughts are only absorbed once another same-path edit follows them;
    // trailing thoughts after the last edit stay outside the run.
    let pendingThoughts: RuntimeChatItem[] = [];
    let cursor = idx + 1;
    while (cursor < items.length) {
      const next = items[cursor]!;
      const nextCategory = categorizeItem(next);
      if (nextCategory === "thought") {
        pendingThoughts.push(next);
        cursor += 1;
        continue;
      }
      if (nextCategory !== "edited") break;
      const nextPath = readEditGroupPath(next);
      if (!nextPath || normalizeEditGroupPath(nextPath) !== normalizedPath) break;
      run.push(...pendingThoughts, next);
      pendingThoughts = [];
      editCount += 1;
      cursor += 1;
    }

    if (editCount < 2) {
      segments.push({ kind: "item", item });
      idx += 1;
      continue;
    }
    segments.push({
      kind: "same-file-edits",
      items: run,
      summary: summarizeSameFileEditRun(run, path, editCount),
    });
    // `run` is the contiguous slice starting at idx (edits + absorbed thoughts).
    idx += run.length;
  }
  return segments;
}

function summarizeSameFileEditRun(
  run: readonly RuntimeChatItem[],
  path: string,
  count: number,
): SameFileEditGroupSummary {
  let added = 0;
  let removed = 0;
  let hasDiffSummary = false;
  let missingDiffSummary = false;
  for (const item of run) {
    if (categorizeItem(item) !== "edited") continue;
    const diffSummary = readEditDiffSummary(item);
    if (diffSummary) {
      hasDiffSummary = true;
      added += diffSummary.added;
      removed += diffSummary.removed;
    } else {
      missingDiffSummary = true;
    }
  }
  return {
    count,
    path,
    ...(hasDiffSummary && !missingDiffSummary ? { diffSummary: { added, removed } } : {}),
  };
}

export function summarizeSameFileEditGroup(
  items: readonly RuntimeChatItem[],
): SameFileEditGroupSummary | null {
  return analyzeEditToolGroup(items).sameFile;
}

export function isEditOnlyToolGroup(items: readonly RuntimeChatItem[]): boolean {
  return analyzeEditToolGroup(items).editOnly;
}

export function readEditGroupPath(item: RuntimeChatItem): string | undefined {
  if (item.type === "file_change") {
    const payload = getRuntimeItemPayload<FileChangePayload>(item, "file_change");
    return payload?.path && payload.path.length > 0 ? payload.path : undefined;
  }
  if (!isToolLikeItem(item)) return undefined;
  const payload = getToolLikePayload(item);
  if (!payload) return undefined;
  const display = deriveToolDisplay(payload);
  if (display.parts?.filePath && display.parts.path.length > 0) return display.parts.path;
  return payload.locations?.find((location) => location.path.length > 0)?.path;
}

export function readEditDiffSummary(
  item: RuntimeChatItem,
): NonNullable<FileChangePayload["diffSummary"]> | undefined {
  if (item.type === "file_change") {
    const payload = getRuntimeItemPayload<FileChangePayload>(item, "file_change");
    return payload?.diffSummary ?? extractAcpDiffSummary(payload);
  }
  if (!isToolLikeItem(item)) return undefined;
  const payload = getToolLikePayload(item);
  return payload && isEditLikeToolPayload(payload) ? extractAcpDiffSummary(payload) : undefined;
}

export function normalizeEditGroupPath(path: string): string {
  return path.trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+/g, "/");
}

export function isToolGroupItem(item: RuntimeChatItem): boolean {
  if (isContextCompactionToolCall(item)) return false;
  if (isPlanProposalToolCall(item)) return false;
  // Reasoning is a first-class group member: providers interleave a Thought
  // before nearly every tool call, so excluding it would break almost every
  // run and disable grouping outright.
  return (
    isToolLikeItem(item) ||
    item.type === "reasoning" ||
    item.type === "command_execution" ||
    item.type === "file_change" ||
    item.type === "web_search"
  );
}

// Completed deferred rows survive as individual items. Group analysis, summary
// and segmentation otherwise reparse each command on every virtualized remount.
// The reducer replaces an item on late payload updates; running rows stay live.
const completedCategories = new WeakMap<RuntimeChatItem, GroupCategory>();

export function categorizeItem(item: RuntimeChatItem): GroupCategory {
  if (item.state !== "completed") return deriveItemCategory(item);
  const cached = completedCategories.get(item);
  if (cached) return cached;
  const category = deriveItemCategory(item);
  completedCategories.set(item, category);
  return category;
}

function deriveItemCategory(item: RuntimeChatItem): GroupCategory {
  if (item.type === "reasoning") return "thought";
  if (item.type === "image_view") return "viewed";
  if (item.type === "command_execution") return categorizeCommandExecution(item);
  if (item.type === "file_change") return "edited";
  if (item.type === "web_search") return "searched";
  const payload = getToolLikePayload(item);
  if (!payload) return "other";
  if (isDelegatedAgentTool(payload)) return "executed";
  if (item.type === "mcp_tool_call" || parseMcpName(payload)) return "mcp";
  if (isPlanToolPayload(payload)) return "plan";

  switch (payload.kind) {
    case "read":
      return "viewed";
    case "search":
    case "fetch":
      return "searched";
    case "edit":
    case "delete":
    case "move":
      return "edited";
    case "execute":
      return "executed";
  }

  const summary = categorizePersistedToolSummary(payload.name ?? "");
  if (summary) return summary;

  const byName = categorizeToolName(payload.name ?? "");
  if (byName !== "other") return byName;
  return categorizeVerbPrefix(payload.name ?? "");
}

export { isToolLikeItem, getToolLikePayload };

export function categorizeCommandExecution(item: RuntimeChatItem): GroupCategory {
  const payload = getRuntimeItemPayload<CommandExecutionPayload>(item, "command_execution");
  const command = readCommandPayloadCommand(payload);
  if (!command && !payload?.actions?.length) return "executed";
  switch (commandPayloadDisplay(payload, command).kind) {
    case "view":
    case "list":
      return "viewed";
    case "search":
      return "searched";
    default:
      return "executed";
  }
}

export function readCommandPayloadCommand(payload: CommandExecutionPayload | undefined): string {
  return payload?.command && payload.command.length > 0
    ? payload.command
    : (readAcpStringField(payload, "command") ?? "");
}

export function categorizeToolName(name: string): GroupCategory {
  if (isPlanToolName(name)) return "plan";
  switch (name) {
    case "Read":
    case "NotebookRead":
      return "viewed";
    case "Grep":
    case "Glob":
    case "LS":
    case "List":
    case "WebSearch":
    case "WebFetch":
    case "ToolSearch":
      return "searched";
    case "Edit":
    case "Write":
    case "MultiEdit":
    case "NotebookEdit":
    case "Patch":
    case "ApplyPatch":
    case "apply_patch":
      return "edited";
    case "Bash":
    case "BashOutput":
    case "KillBash":
    case "KillShell":
      return "executed";
    default:
      return "other";
  }
}

export function isEditLikeToolPayload(payload: ToolCallPayload): boolean {
  switch (payload.kind) {
    case "edit":
    case "delete":
    case "move":
      return true;
  }
  return categorizeToolName(payload.name) === "edited";
}

export function categorizeVerbPrefix(name: string): GroupCategory {
  const t = name.toLowerCase().trim();
  if (t.startsWith("viewing") || t.startsWith("reading") || t.startsWith("read ")) return "viewed";
  if (
    t.startsWith("searching") ||
    t.startsWith("finding") ||
    t.startsWith("grep") ||
    t.startsWith("listing") ||
    t.startsWith("fetch")
  ) {
    return "searched";
  }
  if (
    t.startsWith("editing") ||
    t.startsWith("writing") ||
    t.startsWith("patching") ||
    t.startsWith("creating") ||
    t.startsWith("deleting") ||
    t.startsWith("removing")
  ) {
    return "edited";
  }
  if (t.startsWith("running") || t.startsWith("executing") || t.startsWith("shell")) {
    return "executed";
  }
  return "other";
}
