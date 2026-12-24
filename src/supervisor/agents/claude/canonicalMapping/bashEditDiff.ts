import type { FileChangePayload, RuntimeEvent } from "@/shared/contracts";
import { readDiffSummary } from "../../fileChangeSummary";
import type { ClaudeMapperState, ToolItemState } from "../sdkCanonicalMappingState";
import { buildFileChangeMetadata, readPatchHunks } from "./helpers";

/** Keeps a bulk command (codegen, branch switch) from flooding the transcript with rows. */
const MAX_FILE_ROWS = 50;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function readPaths(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((path): path is string => typeof path === "string" && path.length > 0)
    : [];
}

/** Whether a plugin screened or rewrote the result, wherever the untyped meta records it. */
function hasPluginFlag(meta: unknown): boolean {
  if (!meta || typeof meta !== "object") return false;
  return Object.entries(meta).some(([key, value]) =>
    key === "screened_by_plugin" || key === "rewritten_by_plugin"
      ? value !== undefined && value !== null && value !== false
      : hasPluginFlag(value),
  );
}

/**
 * Surface the files a shell command changed as `file_change` rows.
 *
 * Claude Code often edits through Bash (heredocs, scripts, `sed`) instead of
 * Edit/Write, and reports the outcome in the result's `bashEditDiff`. The SDK
 * types omit that field, so everything here is read defensively. `files` holds
 * hunks for the first few files only; `changedFiles` lists all of them, with
 * `changedLines` (when present) aligned to it by index.
 *
 * The CLI lets a host draw changed lines only when `screened` is false and no
 * plugin screened or rewrote the result; otherwise rows carry file names only.
 */
export function bashEditDiffEvents(
  state: ClaudeMapperState,
  tool: ToolItemState,
  toolUseResult: unknown,
  toolResultMeta: unknown,
): RuntimeEvent[] {
  const diff = asRecord(asRecord(toolUseResult)?.bashEditDiff);
  if (!diff) return [];
  const canShowLines = diff.screened === false && !hasPluginFlag(toolResultMeta);

  const created = new Set(readPaths(diff.createdFiles));
  const deleted = new Set(readPaths(diff.deletedFiles));
  const payloads = new Map<string, FileChangePayload & Record<string, unknown>>();

  for (const entry of Array.isArray(diff.files) ? diff.files : []) {
    const file = asRecord(entry);
    const path = file?.filePath;
    if (!file || typeof path !== "string" || path.length === 0) continue;
    const changeKind =
      file.created === true || created.has(path)
        ? "create"
        : file.deleted === true || deleted.has(path)
          ? "delete"
          : "edit";
    const hunks = canShowLines ? readPatchHunks(file.hunks) : undefined;
    const metadata = hunks ? buildFileChangeMetadata(path, hunks, changeKind) : undefined;
    const diffSummary = readDiffSummary(metadata);
    payloads.set(path, {
      path,
      changeKind,
      ...(diffSummary ? { diffSummary } : {}),
      ...(metadata ? { metadata } : {}),
    });
  }

  const changedLines = Array.isArray(diff.changedLines) ? diff.changedLines : [];
  for (const [index, path] of (Array.isArray(diff.changedFiles)
    ? diff.changedFiles
    : []
  ).entries()) {
    if (typeof path !== "string" || path.length === 0 || payloads.has(path)) continue;
    const diffSummary = canShowLines ? readDiffSummary(changedLines[index]) : undefined;
    payloads.set(path, {
      path,
      changeKind: created.has(path) ? "create" : deleted.has(path) ? "delete" : "edit",
      ...(diffSummary ? { diffSummary } : {}),
    });
  }

  return [...payloads.values()].slice(0, MAX_FILE_ROWS).flatMap((payload, index) => {
    const itemId = `${tool.itemId}:file:${index}`;
    return [
      {
        type: "item.started",
        threadId: state.threadId,
        itemId,
        itemType: "file_change",
        // Already parented, so a sub-agent's step count ticks once per command.
        ...(tool.subAgentParentItemId ? { parentItemId: tool.subAgentParentItemId } : {}),
        payload: { ...payload, status: "success" },
      },
      { type: "item.completed", threadId: state.threadId, itemId },
    ] satisfies RuntimeEvent[];
  });
}
