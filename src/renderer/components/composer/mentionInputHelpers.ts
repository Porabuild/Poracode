import { msg } from "@lingui/core/macro";
import type { LucideIcon } from "lucide-react";
import { i18n } from "@/renderer/i18n/i18n";
import type { AgentSlashCommand, FileEntry, PromptSegment } from "@/shared/contracts";
import {
  fileNameFromPath,
  skillSegmentFromSlashCommand,
  threadMentionLabel,
} from "@/shared/promptContent";
import { createDiffCommentChipElement } from "./DiffCommentChip";
import { createChipElement } from "./FileMentionChip";
import { createMcpMentionChipElement } from "./McpMentionChip";
import { createThreadMentionChipElement } from "./ThreadMentionChip";
import { createSlashCommandChipElement } from "./SlashCommandChip";
import type { MentionEntry } from "./MentionPopover";
import { CHIP_SELECTOR } from "./editorSnapshot";
import { isTokenStartBoundaryChar, type ParsedPastePiece } from "./parsePastedTokens";

/**
 * A composer MCP server offered as an `@`-mention (Browser, Crossagents, Computer
 * Use, …). The caller supplies already-resolved `name`/`icon`/`detail` so this
 * component stays registry-agnostic; `id` is echoed back via `onMcpMentionSelect`
 * when the server still needs enabling. Already-enabled servers are inserted as
 * prompt text so the mention directs the agent for this turn.
 */
export interface McpMentionItem {
  id: string;
  name: string;
  /** Stable non-visible names that should also match the typed query. */
  searchAliases?: readonly string[];
  icon: LucideIcon;
  /** Optional extra context; the popover section header already names the kind. */
  detail?: string;
  enabled: boolean;
}

/** An installed Agent Plugin surfaced as one `@`-mention. */
export interface PluginMentionItem {
  id: string;
  name: string;
  /** Extra terms that match the typed query, from the manifest keywords. */
  searchAliases?: readonly string[];
  detail?: string;
  command: AgentSlashCommand;
  /**
   * MCP mention ids this plugin stands in for. The plugin row replaces those
   * rows in the popover, so selecting it must enable them the way the MCP row
   * would have.
   */
  enablesMcpServerIds?: readonly string[];
}

export interface ThreadMentionItem {
  threadId: string;
  title: string;
  updatedAt: string;
  projectName?: string | undefined;
  environmentName?: string | undefined;
  worktreeName?: string | undefined;
}

/** A crew role offered as an `@`-mention; selecting it inserts plain text. */
export interface CrewMentionItem {
  label: string;
  detail?: string;
}

/** Stable empty lists so omitted mention props don't churn renders. */
export const EMPTY_MCP_MENTIONS: readonly McpMentionItem[] = [];
export const EMPTY_PLUGIN_MENTIONS: readonly PluginMentionItem[] = [];
export const EMPTY_THREAD_MENTIONS: readonly ThreadMentionItem[] = [];
export const EMPTY_CREW_MENTIONS: readonly CrewMentionItem[] = [];

const WORD_CHAR_RE = /[\p{L}\p{N}]/u;

function isWordBoundary(text: string, index: number): boolean {
  if (index <= 0 || index >= text.length) return true;
  return !WORD_CHAR_RE.test(text[index - 1]!) || !WORD_CHAR_RE.test(text[index]!);
}

function labelMatchRank(label: string, query: string): number | null {
  let index = label.indexOf(query);
  if (index === -1) return null;
  let best = 2;
  while (index !== -1) {
    if (isWordBoundary(label, index)) {
      if (isWordBoundary(label, index + query.length)) return 0;
      best = 1;
    }
    index = label.indexOf(query, index + 1);
  }
  return best;
}

function threadMentionMatchRank(item: ThreadMentionItem, query: string): number | null {
  if (query.length === 0) return 0;
  const labelRank = labelMatchRank(threadMentionLabel(item).toLowerCase(), query);
  if (labelRank !== null) return labelRank;
  // Only match raw thread ids on longer queries: ids are UUIDs, so short
  // all-hex queries (e.g. "ed", "da") would flood the result cap with
  // id-only matches and displace title matches.
  if (
    item.projectName?.toLowerCase().includes(query) ||
    item.environmentName?.toLowerCase().includes(query) ||
    item.worktreeName?.toLowerCase().includes(query) ||
    (query.length >= 6 && item.threadId.toLowerCase().includes(query))
  ) {
    return 3;
  }
  return null;
}

export function buildMentionResults(
  fileResults: FileEntry[],
  query: string,
  mcpMentions: readonly McpMentionItem[] = EMPTY_MCP_MENTIONS,
  pluginMentions: readonly PluginMentionItem[] = EMPTY_PLUGIN_MENTIONS,
  threadMentions: readonly ThreadMentionItem[] = EMPTY_THREAD_MENTIONS,
  crewMentions: readonly CrewMentionItem[] = EMPTY_CREW_MENTIONS,
): MentionEntry[] {
  const q = query.trim().toLowerCase();
  // Case-insensitive prefix match on the display name or a stable alias.
  const mcpResults: MentionEntry[] = mcpMentions
    .filter((item) =>
      [item.name, ...(item.searchAliases ?? [])].some((name) => name.toLowerCase().startsWith(q)),
    )
    .map((item) => ({
      type: "mcp",
      path: item.id,
      name: item.name,
      icon: item.icon,
      ...(item.detail ? { detail: item.detail } : {}),
      enabled: item.enabled,
    }));
  const pluginResults: MentionEntry[] = pluginMentions
    .filter((item) =>
      [item.name, ...(item.searchAliases ?? [])].some((name) => name.toLowerCase().startsWith(q)),
    )
    .map((item) => ({
      type: "plugin",
      path: item.id,
      name: item.name,
      ...(item.detail ? { detail: item.detail } : {}),
      command: item.command,
      ...(item.enablesMcpServerIds?.length
        ? { enablesMcpServerIds: item.enablesMcpServerIds }
        : {}),
    }));
  // Base order comes from the producer (useThreadMentionItems); non-empty
  // queries promote stronger title matches while preserving scope/recency ties.
  const matchedThreads: { item: ThreadMentionItem; rank: number }[] = [];
  for (const item of threadMentions) {
    const rank = threadMentionMatchRank(item, q);
    if (rank !== null) matchedThreads.push({ item, rank });
  }
  const orderedThreads =
    q.length === 0 ? matchedThreads : matchedThreads.toSorted((a, b) => a.rank - b.rank);
  const threadResults: MentionEntry[] = orderedThreads
    .slice(0, q.length === 0 ? 3 : 5)
    .map(({ item }) => {
      const base = item.worktreeName || item.threadId.slice(-8);
      const detail = [item.projectName, item.environmentName, base]
        .filter((part): part is string => Boolean(part))
        .join(" · ");
      return {
        type: "thread" as const,
        path: item.threadId,
        name: threadMentionLabel(item),
        detail,
      };
    });
  const crewResults: MentionEntry[] = crewMentions
    .filter((item) => q.length === 0 || item.label.toLowerCase().startsWith(q))
    .map((item) => ({
      type: "crew" as const,
      path: item.label,
      name: item.label,
      ...(item.detail ? { detail: item.detail } : {}),
    }));
  return [...pluginResults, ...mcpResults, ...crewResults, ...threadResults, ...fileResults];
}

export interface TriggerContext {
  textNode: Text;
  triggerIndex: number;
  cursorOffset: number;
}

/**
 * Returns true when the given text node is positioned at the very beginning of
 * its enclosing contentEditable host (no preceding siblings up the ancestor
 * chain). Used to anchor slash-command detection to the start of the input.
 */
function isAtEditorStart(textNode: Text): boolean {
  let node: Node = textNode;
  while (node.parentNode) {
    if (node.previousSibling) return false;
    const parent = node.parentNode;
    if (parent instanceof HTMLElement) {
      const editable = parent.getAttribute("contenteditable") ?? parent.contentEditable;
      if (editable === "true" || editable === "plaintext-only") {
        return true;
      }
    }
    node = parent;
  }
  return false;
}

/**
 * Scan backward from the current cursor position to find an active trigger.
 * `@` and `$` mentions activate at start-of-line or after whitespace anywhere in the
 * input. `/` slash commands only activate when the slash is the first
 * character of the editor, so typing "foo /bar" never opens the command list.
 */
export function detectTriggerContext(triggerChar: string): TriggerContext | null {
  const sel = window.getSelection();
  if (!sel || !sel.isCollapsed || !sel.anchorNode) return null;

  const textNode = sel.anchorNode;
  if (textNode.nodeType !== Node.TEXT_NODE) return null;

  const text = textNode.textContent ?? "";
  const offset = sel.anchorOffset;
  const slashOnly = triggerChar === "/";

  let triggerIndex = -1;
  for (let i = offset - 1; i >= 0; i--) {
    const ch = text[i]!;
    if (ch === triggerChar) {
      if (slashOnly) {
        if (i === 0 && isAtEditorStart(textNode as Text)) {
          triggerIndex = i;
        }
      } else if (i === 0 || /\s/.test(text[i - 1]!)) {
        triggerIndex = i;
      }
      break;
    }
    if (/\s/.test(ch)) break;
  }

  if (triggerIndex < 0) return null;
  return { textNode: textNode as Text, triggerIndex, cursorOffset: offset };
}

export function detectTriggerQuery(triggerChar: string): string | null {
  const ctx = detectTriggerContext(triggerChar);
  if (!ctx) return null;
  return (ctx.textNode.textContent ?? "").slice(ctx.triggerIndex + 1, ctx.cursorOffset);
}

export function detectTriggerRange(triggerChar: string): Range | null {
  const ctx = detectTriggerContext(triggerChar);
  if (!ctx) return null;
  const range = document.createRange();
  range.setStart(ctx.textNode, ctx.triggerIndex);
  range.setEnd(ctx.textNode, ctx.cursorOffset);
  return range;
}

export function hasEditorContent(editor: HTMLDivElement): boolean {
  if (editor.querySelector(CHIP_SELECTOR)) return true;
  return (editor.textContent ?? "").trim().length > 0;
}

/**
 * Purge leftover whitespace-only / empty text nodes when the editor has no
 * meaningful content, so the `:empty` CSS selector matches and the placeholder
 * reappears. Without this, an orphan space text node left over from removing a
 * chip keeps the editor non-`:empty` and the placeholder stays hidden.
 */
export function normalizeEmptyEditor(editor: HTMLDivElement): void {
  if (hasEditorContent(editor)) return;
  if (editor.childNodes.length === 0) return;
  editor.innerHTML = "";
}

export function createEdgeRange(editor: HTMLDivElement, edge: "start" | "end" = "end"): Range {
  const range = document.createRange();
  range.selectNodeContents(editor);
  range.collapse(edge === "start");
  return range;
}

export function placeCaretAtEdge(
  editor: HTMLDivElement,
  edge: "start" | "end" = "end",
): Range | null {
  const sel = window.getSelection();
  if (!sel) return null;
  const range = createEdgeRange(editor, edge);
  sel.removeAllRanges();
  sel.addRange(range);
  return range;
}

/** Chip dataset fields for a skill segment (the caller supplies its own `id`). */
export function skillChipDataset(segment: Extract<PromptSegment, { kind: "skill" }>) {
  return {
    skillName: segment.name,
    ...(segment.path ? { skillPath: segment.path } : {}),
    skillInvocation: segment.invocation,
    skillProvider: segment.provider,
    skillScope: segment.scope,
    ...(segment.pluginId ? { pluginId: segment.pluginId } : {}),
    ...(segment.pluginName ? { pluginName: segment.pluginName } : {}),
  };
}

function createSelectionChipElement(text: string): HTMLSpanElement {
  const chip = document.createElement("span");
  chip.contentEditable = "false";
  chip.dataset.selectionText = text;
  chip.className = "poracode-slash-chip poracode-selection-chip";
  const preview = document.createElement("span");
  preview.dataset.selectionPreview = "true";
  chip.appendChild(preview);
  const remove = document.createElement("button");
  remove.type = "button";
  remove.className = "poracode-diff-comment-chip__delete";
  remove.dataset.chipRemove = "true";
  remove.setAttribute("aria-label", i18n._(msg`Remove`));
  remove.innerHTML =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>';
  chip.appendChild(remove);
  return chip;
}

export function createCommandChipElement(command: string | AgentSlashCommand): HTMLSpanElement {
  const skill = typeof command === "string" ? undefined : skillSegmentFromSlashCommand(command);
  return createSlashCommandChipElement(
    typeof command === "string"
      ? command
      : {
          id: command.id,
          ...(command.skillName ? { skillName: command.skillName } : {}),
          ...(skill ? skillChipDataset(skill) : {}),
        },
  );
}

export function appendTextWithLineBreaks(parent: Node, content: string): void {
  const lines = content.split("\n");
  for (let index = 0; index < lines.length; index++) {
    if (index > 0) parent.appendChild(document.createElement("br"));
    const line = lines[index]!;
    if (line) parent.appendChild(document.createTextNode(line));
  }
}

export function appendParsedPastePieces(parent: Node, pieces: readonly ParsedPastePiece[]): void {
  for (const piece of pieces) {
    if (piece.kind === "text") {
      appendTextWithLineBreaks(parent, piece.content);
    } else if (piece.kind === "slash_command") {
      parent.appendChild(createCommandChipElement(piece.command));
    } else if (piece.kind === "plugin") {
      parent.appendChild(
        createSlashCommandChipElement({
          id: piece.item.command.id,
          ...skillChipDataset(piece.skill),
        }),
      );
    } else if (piece.kind === "mcp") {
      parent.appendChild(createMcpMentionChipElement({ id: piece.item.id, name: piece.item.name }));
    } else if (piece.kind === "thread") {
      parent.appendChild(
        createThreadMentionChipElement({
          threadId: piece.item.threadId,
          title: piece.item.title,
        }),
      );
    } else if (piece.kind === "file") {
      const displayPath = piece.path.replace(/[\\/]+$/u, "");
      parent.appendChild(
        createChipElement({
          path: piece.path,
          name: fileNameFromPath(displayPath) || piece.path,
          isDirectory: piece.isDirectory,
        }),
      );
    }
  }
}

function hasMeaningfulNodes(fragment: DocumentFragment): boolean {
  if (fragment.querySelector(CHIP_SELECTOR) || fragment.querySelector("br")) return true;
  return (fragment.textContent ?? "").length > 0;
}

function endsAtTokenBoundary(node: Node): boolean {
  for (let index = node.childNodes.length - 1; index >= 0; index--) {
    const child = node.childNodes[index]!;
    if (child.nodeType === Node.TEXT_NODE) {
      const text = child.textContent ?? "";
      if (text.length === 0) continue;
      return isTokenStartBoundaryChar(text[text.length - 1]!);
    }
    if (child.nodeType === Node.ELEMENT_NODE) {
      const el = child as HTMLElement;
      if (el.tagName === "BR" || el.matches(CHIP_SELECTOR)) return true;
      if (el.tagName === "DIV" || el.tagName === "P") {
        if (el.childNodes.length === 0) return true;
        return endsAtTokenBoundary(el);
      }
      if (el.childNodes.length > 0) return endsAtTokenBoundary(el);
    }
  }
  return true;
}

function classifyLeading(node: Node, unwrapFirstBlock: boolean): "ws" | "nonws" | "empty" {
  let unwrap = unwrapFirstBlock;
  for (let index = 0; index < node.childNodes.length; index++) {
    const child = node.childNodes[index]!;
    if (child.nodeType === Node.TEXT_NODE) {
      const text = child.textContent ?? "";
      if (text.length === 0) continue;
      return /^\s/u.test(text) ? "ws" : "nonws";
    }
    if (child.nodeType === Node.ELEMENT_NODE) {
      const el = child as HTMLElement;
      if (el.tagName === "BR") return "ws";
      if (el.matches(CHIP_SELECTOR)) return "nonws";
      if (el.tagName === "DIV" || el.tagName === "P") {
        if (!unwrap) return "ws";
        const inner = classifyLeading(el, true);
        if (inner !== "empty") return inner;
        unwrap = false;
        continue;
      }
      if (el.childNodes.length > 0) {
        const inner = classifyLeading(el, false);
        if (inner !== "empty") return inner;
      }
    }
  }
  return "empty";
}

export function inspectPasteContext(
  editor: HTMLDivElement,
  range: Range,
): { atEditorStart: boolean; startsAtTokenBoundary: boolean; followedByWhitespace: boolean } {
  const beforeRange = document.createRange();
  beforeRange.selectNodeContents(editor);
  beforeRange.setEnd(range.startContainer, range.startOffset);
  const beforeFragment = beforeRange.cloneContents();
  const atEditorStart = !hasMeaningfulNodes(beforeFragment);
  const startsAtTokenBoundary = atEditorStart || endsAtTokenBoundary(beforeFragment);

  const afterRange = document.createRange();
  afterRange.selectNodeContents(editor);
  afterRange.setStart(range.endContainer, range.endOffset);
  const afterFragment = afterRange.cloneContents();
  const followedByWhitespace =
    classifyLeading(afterFragment, range.endContainer !== editor) === "ws";

  return { atEditorStart, startsAtTokenBoundary, followedByWhitespace };
}

export function appendPromptSegments(parent: Node, segments: PromptSegment[]): void {
  for (const segment of segments) {
    if (segment.kind === "text") {
      if (segment.selection) {
        parent.appendChild(createSelectionChipElement(segment.content));
        continue;
      }
      appendTextWithLineBreaks(parent, segment.content);
    } else if (segment.kind === "file") {
      parent.appendChild(
        createChipElement({
          path: segment.path,
          name: fileNameFromPath(segment.path),
          isDirectory: false,
        }),
      );
    } else if (segment.kind === "skill") {
      parent.appendChild(
        createSlashCommandChipElement({ id: segment.name, ...skillChipDataset(segment) }),
      );
    } else if (segment.kind === "diff_comment") {
      parent.appendChild(createDiffCommentChipElement(segment));
    } else if (segment.kind === "mcp") {
      parent.appendChild(createMcpMentionChipElement({ id: segment.id, name: segment.name }));
    } else if (segment.kind === "thread") {
      parent.appendChild(
        createThreadMentionChipElement({ threadId: segment.threadId, title: segment.title }),
      );
    }
  }
}
