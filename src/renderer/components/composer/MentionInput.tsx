import {
  forwardRef,
  useEffect,
  useEffectEvent,
  useImperativeHandle,
  useRef,
  useState,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import { Popover, Tooltip, useMediaQuery } from "@heroui/react";
import { msg } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import type { LucideIcon } from "lucide-react";
import { i18n } from "@/renderer/i18n/i18n";
import { useCompactLayout } from "@/renderer/adaptiveLayout";
import {
  registerEditableController,
  type EditableEditController,
} from "@/renderer/components/common/editableEditController";
import { PluginIcon } from "@/renderer/components/plugins/PluginIcon";
import type {
  AgentSlashCommand,
  FileEntry,
  ProjectLocation,
  PromptSegment,
} from "@/shared/contracts";
import {
  fileNameFromPath,
  skillSegmentFromSlashCommand,
  threadMentionLabel,
} from "@/shared/promptContent";
import { createDiffCommentChipElement } from "./DiffCommentChip";
import { createChipElement, type FileMentionData } from "./FileMentionChip";
import { createMcpMentionChipElement } from "./McpMentionChip";
import { createThreadMentionChipElement } from "./ThreadMentionChip";
import { createSlashCommandChipElement } from "./SlashCommandChip";
import { MentionPopover, type MentionEntry } from "./MentionPopover";
import { useDebouncedFileSearch } from "./useDebouncedFileSearch";
import { CHIP_SELECTOR } from "./editorSnapshot";
import {
  isTokenStartBoundaryChar,
  parsePastedTokens,
  type ParsedPastePiece,
} from "./parsePastedTokens";
import { serializeToSegments, flattenSegments } from "./serializeMentions";
import { caretLineEdges, type CaretLineEdges } from "./caretLine";
import {
  historyActionForKey,
  useComposerUndoHistory,
  type ExternalUndoChange,
} from "./useComposerUndoHistory";
import type { VoiceInputHandle } from "./VoiceInputButton";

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

const EMPTY_SLASH_COMMANDS: readonly AgentSlashCommand[] = [];
/** Stable empty list so an omitted `mcpMentions` prop doesn't churn renders. */
const EMPTY_MCP_MENTIONS: readonly McpMentionItem[] = [];
const EMPTY_PLUGIN_MENTIONS: readonly PluginMentionItem[] = [];
const EMPTY_THREAD_MENTIONS: readonly ThreadMentionItem[] = [];
const EMPTY_CREW_MENTIONS: readonly CrewMentionItem[] = [];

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

export interface MentionInputHandle {
  /** Get structured segments (text + file mentions) for the adapter pipeline. */
  serializeSegments(): PromptSegment[];
  /** Flatten to a display string (convenience). */
  serialize(): string;
  /**
   * Rebuild the editor content from previously serialized segments. This
   * starts a fresh undo history unless `undoable` is set, in which case the
   * restore is one undo step on top of what the user had typed. When the
   * restore also replaced state outside the editor, such as attachments, pass
   * that change as `undoable` so undo and redo carry it along with the text.
   */
  restoreFromSegments(
    segments: PromptSegment[],
    options?: { undoable?: boolean | ExternalUndoChange },
  ): void;
  /** Whether the caret is on the editor's first or last visual line. */
  caretLineEdges(): CaretLineEdges;
  /** Focus the editor with the caret at the start or end of its content. */
  placeCaret(at: "start" | "end"): void;
  focus(): void;
  clear(): void;
  insertText(text: string): void;
  insertSegments(segments: PromptSegment[], options?: { atEnd?: boolean; focus?: boolean }): void;
  previewVoiceTranscript(text: string): void;
  commitVoiceTranscript(text: string): void;
  clearVoiceTranscriptPreview(): void;
  insertSlashCommand(command: string | AgentSlashCommand): void;
}

interface MentionState {
  query: string;
}

interface TriggerContext {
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
function detectTriggerContext(triggerChar: string): TriggerContext | null {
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

function detectTriggerQuery(triggerChar: string): string | null {
  const ctx = detectTriggerContext(triggerChar);
  if (!ctx) return null;
  return (ctx.textNode.textContent ?? "").slice(ctx.triggerIndex + 1, ctx.cursorOffset);
}

function detectTriggerRange(triggerChar: string): Range | null {
  const ctx = detectTriggerContext(triggerChar);
  if (!ctx) return null;
  const range = document.createRange();
  range.setStart(ctx.textNode, ctx.triggerIndex);
  range.setEnd(ctx.textNode, ctx.cursorOffset);
  return range;
}

function hasEditorContent(editor: HTMLDivElement): boolean {
  if (editor.querySelector(CHIP_SELECTOR)) return true;
  return (editor.textContent ?? "").trim().length > 0;
}

/**
 * Purge leftover whitespace-only / empty text nodes when the editor has no
 * meaningful content, so the `:empty` CSS selector matches and the placeholder
 * reappears. Without this, an orphan space text node left over from removing a
 * chip keeps the editor non-`:empty` and the placeholder stays hidden.
 */
function normalizeEmptyEditor(editor: HTMLDivElement): void {
  if (hasEditorContent(editor)) return;
  if (editor.childNodes.length === 0) return;
  editor.innerHTML = "";
}

function placeCaretAtEdge(editor: HTMLDivElement, edge: "start" | "end" = "end"): Range | null {
  const sel = window.getSelection();
  if (!sel) return null;
  const range = document.createRange();
  range.selectNodeContents(editor);
  range.collapse(edge === "start");
  sel.removeAllRanges();
  sel.addRange(range);
  return range;
}

/** Chip dataset fields for a skill segment (the caller supplies its own `id`). */
function skillChipDataset(segment: Extract<PromptSegment, { kind: "skill" }>) {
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

export function SelectionPreview({ text }: { text: string }) {
  const { t } = useLingui();
  const compact = useCompactLayout();
  const coarse = useMediaQuery("(hover: none), (pointer: coarse)");
  const label = <span className="poracode-slash-chip__name">{text.replace(/\s+/g, " ")}</span>;

  if (compact || coarse) {
    return (
      <Popover>
        <Popover.Trigger className="poracode-selection-chip__trigger">{label}</Popover.Trigger>
        <Popover.Content placement="top" className="w-80 max-w-[calc(100vw-2rem)] p-0">
          <Popover.Dialog
            aria-label={t`Preview`}
            data-selection-preview-dialog=""
            className="max-h-[50dvh] overflow-y-auto overscroll-contain whitespace-pre-wrap break-words p-3 text-xs"
          >
            {text}
          </Popover.Dialog>
        </Popover.Content>
      </Popover>
    );
  }

  return (
    <Tooltip delay={300}>
      <Tooltip.Trigger className="poracode-selection-chip__trigger">{label}</Tooltip.Trigger>
      <Tooltip.Content
        placement="top"
        className="max-h-72 max-w-96 overflow-auto whitespace-pre-wrap break-words"
      >
        {text}
      </Tooltip.Content>
    </Tooltip>
  );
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

function createCommandChipElement(command: string | AgentSlashCommand): HTMLSpanElement {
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

function appendTextWithLineBreaks(parent: Node, content: string): void {
  const lines = content.split("\n");
  for (let index = 0; index < lines.length; index++) {
    if (index > 0) parent.appendChild(document.createElement("br"));
    const line = lines[index]!;
    if (line) parent.appendChild(document.createTextNode(line));
  }
}

function appendParsedPastePieces(parent: Node, pieces: readonly ParsedPastePiece[]): void {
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

function inspectPasteContext(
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

function appendPromptSegments(parent: Node, segments: PromptSegment[]): void {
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

export const MentionInput = forwardRef<
  MentionInputHandle,
  {
    autoFocus?: boolean;
    compact?: boolean;
    disabled?: boolean;
    placeholder: string;
    ariaDescribedBy?: string;
    projectLocation: ProjectLocation | undefined;
    projectId?: string;
    onTextChange: (hasText: boolean) => void;
    onSubmit: (segments: PromptSegment[]) => void;
    onPasteImage?: (file: File) => void;
    /**
     * Available slash commands and skills for this composer, used to convert
     * pasted `/command` and `$skill` tokens into badges.
     */
    slashCommands?: readonly AgentSlashCommand[];
    /**
     * Composer MCP servers to offer as `@`-mentions (Browser, Crossagents,
     * Computer Use). Enabled entries remain as prompt text; disabled entries
     * call `onMcpMentionSelect` so the composer can enable them first.
     */
    mcpMentions?: readonly McpMentionItem[];
    pluginMentions?: readonly PluginMentionItem[];
    threadMentions?: readonly ThreadMentionItem[];
    crewMentions?: readonly CrewMentionItem[];
    onMcpMentionSelect?: (id: string) => void;
    /** Portal target for the mention popover; see MentionPopover.portalContainer. */
    popoverPortalContainer?: Element | null;
    /** `$` queries retain their prefix to restrict suggestions to skills. */
    onSlashCommandChange?: (query: string | null) => void;
    commandListId?: string;
    commandActiveDescendant?: string;
    submitOnEnter?: boolean;
    /**
     * Called before MentionInput's own key handling (after the mention popover
     * absorbs navigation keys). Ctrl/Cmd+Enter is offered before the popover.
     * Return `true` to indicate the key was handled and stop further processing.
     */
    onInterceptKey?: (e: React.KeyboardEvent<HTMLDivElement>) => boolean;
    /** Optional voice-input handle so the right-click menu can toggle dictation. */
    voiceInputRef?: RefObject<VoiceInputHandle | null>;
  }
>(function MentionInput(props, ref) {
  const {
    autoFocus,
    compact,
    disabled,
    placeholder,
    projectLocation,
    projectId,
    onTextChange,
    onSubmit,
    onPasteImage,
    onMcpMentionSelect,
    onSlashCommandChange,
    commandListId,
    commandActiveDescendant,
    submitOnEnter = true,
    onInterceptKey,
    voiceInputRef,
  } = props;
  const slashCommands = props.slashCommands ?? EMPTY_SLASH_COMMANDS;
  const mcpMentions = props.mcpMentions ?? EMPTY_MCP_MENTIONS;
  const pluginMentions = props.pluginMentions ?? EMPTY_PLUGIN_MENTIONS;
  const threadMentions = props.threadMentions ?? EMPTY_THREAD_MENTIONS;
  const crewMentions = props.crewMentions ?? EMPTY_CREW_MENTIONS;
  // Stable dependency key: which MCP mentions are offered, independent of the
  // array's per-render identity (mirrors the old boolean flags in the effect).
  const mcpMentionKey = mcpMentions.map((item) => `${item.id}:${item.enabled}`).join(",");
  const pluginMentionKey = pluginMentions.map((item) => item.id).join(",");
  const threadMentionKey = threadMentions
    .map(
      (item) =>
        `${item.threadId}:${item.updatedAt}:${item.title}:${item.projectName ?? ""}:${item.environmentName ?? ""}:${item.worktreeName ?? ""}`,
    )
    .join(",");
  const crewMentionKey = crewMentions.map((item) => `${item.label}:${item.detail ?? ""}`).join(",");
  const editorRef = useRef<HTMLDivElement>(null);
  const [pluginIconTargets, setPluginIconTargets] = useState<HTMLElement[]>([]);
  const [selectionPreviewTargets, setSelectionPreviewTargets] = useState<HTMLElement[]>([]);
  const imeConfirmEventTimeStampRef = useRef<number | null>(null);
  const plainPasteRequestedAtRef = useRef<number | null>(null);
  const lastSlashQueryRef = useRef<string | null>(null);
  const voicePreviewRef = useRef<HTMLSpanElement | null>(null);
  const [mention, setMention] = useState<MentionState | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);
  const undoHistory = useComposerUndoHistory(editorRef, () => {
    voicePreviewRef.current = null;
    checkMentionState();
    notifyTextChange();
  });

  const fileResults = useDebouncedFileSearch(
    projectLocation,
    mention?.query ?? "",
    mention !== null,
    projectId,
  );
  const results = buildMentionResults(
    fileResults,
    mention?.query ?? "",
    mcpMentions,
    pluginMentions,
    threadMentions,
    crewMentions,
  );

  // Restart keyboard navigation at the top whenever the query or the result
  // set changes, tracked as a render snapshot instead of a sync setState in
  // an effect.
  const [prevMentionResults, setPrevMentionResults] = useState({
    query: mention?.query,
    files: fileResults,
    mcp: mcpMentionKey,
    plugin: pluginMentionKey,
    thread: threadMentionKey,
    crew: crewMentionKey,
  });
  if (
    prevMentionResults.query !== mention?.query ||
    prevMentionResults.files !== fileResults ||
    prevMentionResults.mcp !== mcpMentionKey ||
    prevMentionResults.plugin !== pluginMentionKey ||
    prevMentionResults.thread !== threadMentionKey ||
    prevMentionResults.crew !== crewMentionKey
  ) {
    setPrevMentionResults({
      query: mention?.query,
      files: fileResults,
      mcp: mcpMentionKey,
      plugin: pluginMentionKey,
      thread: threadMentionKey,
      crew: crewMentionKey,
    });
    setActiveIndex(0);
  }

  function insertPlainText(text: string) {
    undoHistory.edit(() => insertPlainTextAtCaret(text));
  }

  function insertPlainTextAtCaret(text: string) {
    const editor = editorRef.current;
    const trimmed = text.trim();
    if (!editor || !trimmed) return;

    editor.focus();
    const sel = window.getSelection();
    const selectionInsideEditor =
      sel?.rangeCount && sel.anchorNode ? editor.contains(sel.anchorNode) : false;
    const range = selectionInsideEditor ? sel!.getRangeAt(0) : placeCaretAtEdge(editor);
    if (!range) return;

    const precedingRange = document.createRange();
    precedingRange.selectNodeContents(editor);
    precedingRange.setEnd(range.startContainer, range.startOffset);
    const prefix =
      precedingRange.toString().length > 0 && !/\s$/.test(precedingRange.toString()) ? " " : "";
    const node = document.createTextNode(prefix + trimmed);
    range.deleteContents();
    range.insertNode(node);
    range.setStartAfter(node);
    range.collapse(true);
    sel?.removeAllRanges();
    sel?.addRange(range);
    checkMentionState();
    notifyTextChange();
  }

  function clearVoicePreviewNode() {
    const preview = voicePreviewRef.current;
    if (preview?.isConnected) {
      preview.remove();
    }
    voicePreviewRef.current = null;
    notifyTextChange();
  }

  function insertSegmentsAtCaret(
    segments: PromptSegment[],
    options?: { atEnd?: boolean; focus?: boolean },
  ) {
    const editor = editorRef.current;
    if (!editor || segments.length === 0) return;

    if (options?.focus !== false) editor.focus();
    const selection = window.getSelection();
    const selectionInsideEditor =
      !options?.atEnd && selection?.rangeCount && selection.anchorNode
        ? editor.contains(selection.anchorNode)
        : false;
    const range = selectionInsideEditor ? selection!.getRangeAt(0) : placeCaretAtEdge(editor);
    if (!range) return;

    const precedingRange = document.createRange();
    precedingRange.selectNodeContents(editor);
    precedingRange.setEnd(range.startContainer, range.startOffset);
    const fragment = document.createDocumentFragment();
    const firstSegment = segments[0];
    const hasExplicitLeadingWhitespace =
      firstSegment?.kind === "text" && /^\s/.test(firstSegment.content);
    if (
      precedingRange.toString().length > 0 &&
      !/\s$/.test(precedingRange.toString()) &&
      !hasExplicitLeadingWhitespace
    ) {
      fragment.appendChild(document.createTextNode(" "));
    }
    appendPromptSegments(fragment, segments);
    const lastNode = fragment.lastChild;
    if (!lastNode) return;

    range.deleteContents();
    range.insertNode(fragment);
    range.setStartAfter(lastNode);
    range.collapse(true);
    if (options?.focus !== false) {
      selection?.removeAllRanges();
      selection?.addRange(range);
    }
    checkMentionState();
    notifyTextChange();
  }

  function replaceSlashQuery(command: string | AgentSlashCommand) {
    const editor = editorRef.current;
    if (!editor) return;

    const skillRange = detectTriggerRange("$");
    const range = skillRange ?? detectTriggerRange("/");
    if (!range) return;

    const sel = window.getSelection();
    if (!sel) return;

    sel.removeAllRanges();
    sel.addRange(range);
    range.deleteContents();

    const chip = createCommandChipElement(command);
    range.insertNode(chip);

    // Trailing space keeps the cursor visually separate from the chip and
    // matches the legacy "/id " plain-text behavior.
    const space = document.createTextNode(" ");
    chip.after(space);

    // Strip any browser-inserted empty siblings before the chip
    // (empty text nodes, lone <br>, empty wrappers) that would render as
    // a blank line above the badge.
    let prev: Node | null = skillRange ? null : chip.previousSibling;
    while (prev) {
      const next: Node | null = prev.previousSibling;
      if (prev.nodeType === Node.TEXT_NODE && (prev.textContent ?? "") === "") {
        prev.parentNode?.removeChild(prev);
      } else if (prev.nodeType === Node.ELEMENT_NODE) {
        const el = prev as HTMLElement;
        const isBr = el.tagName === "BR";
        const isEmptyWrapper =
          (el.tagName === "DIV" || el.tagName === "P") &&
          el.childNodes.length === 0 &&
          (el.textContent ?? "") === "";
        if (isBr || isEmptyWrapper) {
          el.remove();
        } else {
          break;
        }
      } else {
        break;
      }
      prev = next;
    }

    const newRange = document.createRange();
    newRange.setStartAfter(space);
    newRange.collapse(true);
    sel.removeAllRanges();
    sel.addRange(newRange);

    if (lastSlashQueryRef.current !== null) {
      lastSlashQueryRef.current = null;
      onSlashCommandChange?.(null);
    }
    notifyTextChange();
  }

  useImperativeHandle(ref, () => ({
    serializeSegments() {
      if (!editorRef.current) return [];
      return serializeToSegments(editorRef.current);
    },
    serialize() {
      if (!editorRef.current) return "";
      return flattenSegments(serializeToSegments(editorRef.current));
    },
    restoreFromSegments(
      segments: PromptSegment[],
      options?: { undoable?: boolean | ExternalUndoChange },
    ) {
      const editor = editorRef.current;
      if (!editor) return;
      const restore = () => {
        voicePreviewRef.current = null;
        editor.innerHTML = "";
        appendPromptSegments(editor, segments);
        onTextChange(hasEditorContent(editor));
      };
      const undoable = options?.undoable;
      if (undoable) {
        undoHistory.edit(restore, undoable === true ? undefined : undoable);
      } else {
        restore();
        undoHistory.reset();
      }
    },
    caretLineEdges() {
      if (!editorRef.current) return { first: false, last: false };
      return caretLineEdges(editorRef.current);
    },
    placeCaret(at: "start" | "end") {
      const editor = editorRef.current;
      if (!editor) return;
      editor.focus();
      placeCaretAtEdge(editor, at);
    },
    focus() {
      editorRef.current?.focus();
    },
    clear() {
      if (editorRef.current) {
        voicePreviewRef.current = null;
        editorRef.current.innerHTML = "";
        setMention(null);
        if (lastSlashQueryRef.current !== null) {
          lastSlashQueryRef.current = null;
          onSlashCommandChange?.(null);
        }
        undoHistory.reset();
      }
    },
    insertText(text: string) {
      insertPlainText(text);
    },
    insertSegments(segments: PromptSegment[], options?: { atEnd?: boolean; focus?: boolean }) {
      undoHistory.edit(() => insertSegmentsAtCaret(segments, options));
    },
    previewVoiceTranscript(text: string) {
      const editor = editorRef.current;
      const trimmed = text.trim();
      if (!editor) return;
      if (!trimmed) {
        clearVoicePreviewNode();
        return;
      }

      const existing = voicePreviewRef.current;
      if (existing?.isConnected) {
        existing.textContent = `${existing.dataset.voicePrefix ?? ""}${trimmed}`;
        notifyTextChange();
        return;
      }

      editor.focus();
      const sel = window.getSelection();
      const selectionInsideEditor =
        sel?.rangeCount && sel.anchorNode ? editor.contains(sel.anchorNode) : false;
      const range = selectionInsideEditor ? sel!.getRangeAt(0) : placeCaretAtEdge(editor);
      if (!range) return;

      const precedingRange = document.createRange();
      precedingRange.selectNodeContents(editor);
      precedingRange.setEnd(range.startContainer, range.startOffset);
      const prefix =
        precedingRange.toString().length > 0 && !/\s$/.test(precedingRange.toString()) ? " " : "";
      const node = document.createElement("span");
      node.dataset.voiceTranscriptPreview = "true";
      node.dataset.voicePrefix = prefix;
      node.textContent = prefix + trimmed;
      // The preview replaces any selected text, so keep the editor as it was
      // for the undo step the committed transcript records.
      undoHistory.beginEdit();
      range.deleteContents();
      range.insertNode(node);
      range.setStartAfter(node);
      range.collapse(true);
      sel?.removeAllRanges();
      sel?.addRange(range);
      voicePreviewRef.current = node;
      checkMentionState();
      notifyTextChange();
    },
    commitVoiceTranscript(text: string) {
      const trimmed = text.trim();
      const preview = voicePreviewRef.current;
      if (!preview?.isConnected) {
        undoHistory.finishEdit(() => insertPlainTextAtCaret(trimmed));
        return;
      }

      if (!trimmed) {
        clearVoicePreviewNode();
        return;
      }

      // This step goes from the editor before the first preview straight to
      // the committed transcript, with the selection the preview replaced.
      undoHistory.finishEdit(() => {
        const node = document.createTextNode(`${preview.dataset.voicePrefix ?? ""}${trimmed}`);
        preview.replaceWith(node);
        voicePreviewRef.current = null;
        const sel = window.getSelection();
        const range = document.createRange();
        range.setStartAfter(node);
        range.collapse(true);
        sel?.removeAllRanges();
        sel?.addRange(range);
        checkMentionState();
        notifyTextChange();
      });
    },
    clearVoiceTranscriptPreview() {
      clearVoicePreviewNode();
    },
    insertSlashCommand(command: string | AgentSlashCommand) {
      undoHistory.edit(() => replaceSlashQuery(command));
    },
  }));

  useEffect(() => {
    if (autoFocus) {
      editorRef.current?.focus();
    }
  }, [autoFocus]);

  useEffect(() => {
    const editor = editorRef.current;
    if (!editor) return;
    let currentTargets: HTMLElement[] = [];
    const syncPluginIcons = () => {
      const targets = [...editor.querySelectorAll<HTMLElement>("[data-plugin-icon]")];
      if (
        targets.length === currentTargets.length &&
        targets.every((target, index) => target === currentTargets[index])
      ) {
        return;
      }
      for (const target of targets) {
        // Undo snapshots can restore cloned artwork; the portal owns its replacement.
        if (!currentTargets.includes(target)) target.replaceChildren();
      }
      currentTargets = targets;
      setPluginIconTargets(targets);
    };
    const observer = new MutationObserver(syncPluginIcons);
    observer.observe(editor, { childList: true, subtree: true });
    syncPluginIcons();
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const editor = editorRef.current;
    if (!editor) return;
    let currentTargets: HTMLElement[] = [];
    const syncPreviews = () => {
      const targets = [...editor.querySelectorAll<HTMLElement>("[data-selection-preview]")];
      if (
        targets.length === currentTargets.length &&
        targets.every((target, index) => target === currentTargets[index])
      )
        return;
      for (const target of targets) {
        if (!currentTargets.includes(target)) target.replaceChildren();
      }
      currentTargets = targets;
      setSelectionPreviewTargets(targets);
    };
    const observer = new MutationObserver(syncPreviews);
    observer.observe(editor, { childList: true, subtree: true });
    syncPreviews();
    return () => observer.disconnect();
  }, []);

  function checkMentionState() {
    const query = detectTriggerQuery("@");
    setMention(query !== null ? { query } : null);
    const skillQuery = detectTriggerQuery("$");
    const nextSlash =
      query === null ? (skillQuery !== null ? `$${skillQuery}` : detectTriggerQuery("/")) : null;
    if (lastSlashQueryRef.current !== nextSlash) {
      lastSlashQueryRef.current = nextSlash;
      onSlashCommandChange?.(nextSlash);
    }
  }

  function notifyTextChange() {
    const editor = editorRef.current;
    if (!editor) return;
    normalizeEmptyEditor(editor);
    onTextChange(hasEditorContent(editor));
  }

  function insertMention(entry: MentionEntry) {
    undoHistory.edit(() => replaceMentionQuery(entry));
  }

  function replaceMentionQuery(entry: MentionEntry) {
    if (!editorRef.current) return;

    const range = detectTriggerRange("@");
    if (!range) return;

    if (entry.type === "crew") {
      const sel = window.getSelection();
      if (!sel) return;
      sel.removeAllRanges();
      sel.addRange(range);
      range.deleteContents();
      const text = document.createTextNode(`@${entry.name} `);
      range.insertNode(text);
      const nextRange = document.createRange();
      nextRange.setStartAfter(text);
      nextRange.collapse(true);
      sel.removeAllRanges();
      sel.addRange(nextRange);
      setMention(null);
      notifyTextChange();
      return;
    }

    if (entry.type === "thread") {
      const sel = window.getSelection();
      if (!sel) return;
      sel.removeAllRanges();
      sel.addRange(range);
      range.deleteContents();
      const chip = createThreadMentionChipElement({ threadId: entry.path, title: entry.name });
      range.insertNode(chip);
      const space = document.createTextNode("\u00a0");
      chip.after(space);
      const nextRange = document.createRange();
      nextRange.setStartAfter(space);
      nextRange.collapse(true);
      sel.removeAllRanges();
      sel.addRange(nextRange);
      setMention(null);
      notifyTextChange();
      return;
    }

    if (entry.type === "mcp" || entry.type === "plugin") {
      const pluginSegment =
        entry.type === "plugin" ? skillSegmentFromSlashCommand(entry.command) : undefined;
      if (entry.type === "plugin" && !pluginSegment) return;
      const sel = window.getSelection();
      if (!sel) return;
      sel.removeAllRanges();
      sel.addRange(range);
      range.deleteContents();

      if (entry.type === "plugin") {
        if (!pluginSegment) return;
        const chip = createSlashCommandChipElement({
          id: entry.command.id,
          ...skillChipDataset(pluginSegment),
        });
        range.insertNode(chip);
        const space = document.createTextNode(" ");
        chip.after(space);
        const nextRange = document.createRange();
        nextRange.setStartAfter(space);
        nextRange.collapse(true);
        sel.removeAllRanges();
        sel.addRange(nextRange);
        // The plugin row supersedes the MCP rows for the servers it wraps, so
        // it has to turn them on as well — otherwise the skill lands without
        // the tools it describes.
        entry.enablesMcpServerIds?.forEach((id) => onMcpMentionSelect?.(id));
      } else if (entry.enabled) {
        const chip = createMcpMentionChipElement({ id: entry.path, name: entry.name });
        range.insertNode(chip);
        // Trailing nbsp keeps the caret visually separate from the chip, matching
        // the file mention chip.
        const space = document.createTextNode(" ");
        chip.after(space);
        const nextRange = document.createRange();
        nextRange.setStartAfter(space);
        nextRange.collapse(true);
        sel.removeAllRanges();
        sel.addRange(nextRange);
      } else {
        onMcpMentionSelect?.(entry.path);
      }

      setMention(null);
      notifyTextChange();
      return;
    }

    const mentionData: FileMentionData = {
      path: entry.path,
      name: entry.name,
      isDirectory: entry.type === "directory",
    };

    const chip = createChipElement(mentionData);

    const sel = window.getSelection();
    if (!sel) return;

    sel.removeAllRanges();
    sel.addRange(range);
    range.deleteContents();
    range.insertNode(chip);

    // Insert a space text node after the chip for cursor placement
    const space = document.createTextNode("\u00A0");
    chip.after(space);

    // Move cursor after the space
    const newRange = document.createRange();
    newRange.setStartAfter(space);
    newRange.collapse(true);
    sel.removeAllRanges();
    sel.addRange(newRange);

    setMention(null);
    notifyTextChange();
  }

  function handleInput(e: React.FormEvent<HTMLDivElement>) {
    checkMentionState();
    notifyTextChange();
    const native = e.nativeEvent as InputEvent;
    if (!native.isComposing) undoHistory.commitInput(native.inputType ?? "");
  }

  // React's onBeforeInput is built from keypress events and has no inputType,
  // so listen for the native event.
  const handleNativeBeforeInput = useEffectEvent((e: InputEvent) => {
    if (e.inputType === "historyUndo" || e.inputType === "historyRedo") {
      e.preventDefault();
      undoHistory.apply(e.inputType === "historyUndo" ? "undo" : "redo");
      return;
    }
    if (!e.isComposing) undoHistory.beforeInput(e.inputType);
  });
  useEffect(() => {
    const editor = editorRef.current;
    if (!editor) return;
    const listener = (e: InputEvent) => handleNativeBeforeInput(e);
    editor.addEventListener("beforeinput", listener);
    return () => editor.removeEventListener("beforeinput", listener);
  }, []);

  function pasteTextAtSelection(
    rawText: string,
    populate: (
      fragment: DocumentFragment,
      text: string,
      editor: HTMLDivElement,
      range: Range,
    ) => void,
    options?: { fallbackToEnd?: boolean },
  ) {
    if (disabled) return;
    // Windows puts \r\n line endings on the clipboard.
    const text = rawText.replace(/\r\n?/g, "\n");
    const editor = editorRef.current;
    const sel = window.getSelection();
    if (!text || !editor || !sel) return;
    let initialRange = sel.rangeCount > 0 ? sel.getRangeAt(0) : null;
    if (
      !initialRange ||
      !editor.contains(initialRange.startContainer) ||
      !editor.contains(initialRange.endContainer)
    ) {
      if (!options?.fallbackToEnd) return;
      editor.focus();
      initialRange = placeCaretAtEdge(editor, "end");
      if (!initialRange) return;
    }
    undoHistory.edit(() => {
      const range = sel.rangeCount > 0 ? sel.getRangeAt(0) : initialRange;
      const fragment = document.createDocumentFragment();
      populate(fragment, text, editor, range);
      const lastNode = fragment.lastChild;
      range.deleteContents();
      if (lastNode) {
        range.insertNode(fragment);
        if (lastNode.nodeType === Node.TEXT_NODE) {
          range.setStart(lastNode, (lastNode as Text).length);
        } else {
          range.setStartAfter(lastNode);
        }
      }
      range.collapse(true);
      sel.removeAllRanges();
      sel.addRange(range);
      checkMentionState();
      notifyTextChange();
    });
  }

  function insertPlainTextAtSelection(rawText: string) {
    pasteTextAtSelection(
      rawText,
      (fragment, text) => {
        appendTextWithLineBreaks(fragment, text);
      },
      { fallbackToEnd: true },
    );
  }

  function deleteSelectionRange(savedRange: Range) {
    const editor = editorRef.current;
    if (disabled || !editor || savedRange.collapsed) return;
    if (!editor.contains(savedRange.startContainer) || !editor.contains(savedRange.endContainer)) {
      return;
    }
    undoHistory.edit(() => {
      const range = savedRange.cloneRange();
      range.deleteContents();
      range.collapse(true);
      const sel = window.getSelection();
      if (sel) {
        sel.removeAllRanges();
        sel.addRange(range);
      }
      checkMentionState();
      notifyTextChange();
    });
  }

  function clearUndoably() {
    const editor = editorRef.current;
    if (disabled || !editor || !hasEditorContent(editor)) return;
    undoHistory.edit(() => {
      editor.replaceChildren();
      setMention(null);
      lastSlashQueryRef.current = null;
      onSlashCommandChange?.(null);
      notifyTextChange();
      placeCaretAtEdge(editor, "start");
    });
  }

  const editControllerRef = useRef<EditableEditController | null>(null);
  useEffect(() => {
    editControllerRef.current = {
      canUndo: () => !disabled && undoHistory.canUndo(),
      canRedo: () => !disabled && undoHistory.canRedo(),
      undo: () => {
        if (!disabled) undoHistory.apply("undo");
      },
      redo: () => {
        if (!disabled) undoHistory.apply("redo");
      },
      hasContent: () => (editorRef.current ? hasEditorContent(editorRef.current) : false),
      pastePlainText: insertPlainTextAtSelection,
      deleteSelection: deleteSelectionRange,
      clear: clearUndoably,
      voiceInput: {
        canToggle: () => Boolean(voiceInputRef?.current?.canToggle?.()),
        isActive: () => Boolean(voiceInputRef?.current?.isActive?.()),
        toggle: () => voiceInputRef?.current?.toggle() ?? false,
      },
    };
  });

  useEffect(() => {
    const editor = editorRef.current;
    if (!editor) return;
    return registerEditableController(editor, {
      canUndo: () => editControllerRef.current?.canUndo() ?? false,
      canRedo: () => editControllerRef.current?.canRedo() ?? false,
      undo: () => editControllerRef.current?.undo(),
      redo: () => editControllerRef.current?.redo(),
      hasContent: () => editControllerRef.current?.hasContent() ?? false,
      pastePlainText: (text) => editControllerRef.current?.pastePlainText(text),
      deleteSelection: (range) => editControllerRef.current?.deleteSelection(range),
      clear: () => editControllerRef.current?.clear(),
      voiceInput: {
        canToggle: () => editControllerRef.current?.voiceInput?.canToggle() ?? false,
        isActive: () => editControllerRef.current?.voiceInput?.isActive() ?? false,
        toggle: () => editControllerRef.current?.voiceInput?.toggle() ?? false,
      },
    });
  }, []);

  function handleKeyDown(e: React.KeyboardEvent<HTMLDivElement>) {
    if ((e.target as Element).closest("[data-chip-remove], [data-selection-preview]")) return;
    if (e.nativeEvent.isComposing || e.keyCode === 229) {
      if (e.key === "Enter") {
        const timeStamp = e.nativeEvent.timeStamp;
        imeConfirmEventTimeStampRef.current = timeStamp > 0 ? timeStamp : null;
      }
      return;
    }
    // An IME can replay its confirming Enter after composition ends (macOS
    // Korean does this), keeping the same native timestamp but clearing the
    // composition flags. The next physical Enter has a distinct timestamp.
    if (e.key === "Enter" && e.nativeEvent.timeStamp === imeConfirmEventTimeStampRef.current) {
      e.preventDefault();
      return;
    }
    imeConfirmEventTimeStampRef.current = null;
    const historyAction = historyActionForKey(e);
    if (historyAction) {
      e.preventDefault();
      undoHistory.apply(historyAction);
      return;
    }
    const isModifierOnlyKey =
      e.key === "Shift" || e.key === "Control" || e.key === "Meta" || e.key === "Alt";
    if (!isModifierOnlyKey) {
      const isPlainPasteChord =
        e.key.toLowerCase() === "v" && e.shiftKey && ((e.ctrlKey && !e.altKey) || e.metaKey);
      plainPasteRequestedAtRef.current = isPlainPasteChord ? performance.now() : null;
    }
    // Caller-owned submit shortcuts take precedence over autocomplete. Plain
    // Enter still accepts the highlighted suggestion below.
    const modifiedEnter = e.key === "Enter" && (e.ctrlKey || e.metaKey);
    if (modifiedEnter && onInterceptKey?.(e)) return;
    // When popover is open, capture navigation keys
    if (mention && results.length > 0) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setActiveIndex((prev) => (prev + 1) % results.length);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setActiveIndex((prev) => (prev - 1 + results.length) % results.length);
        return;
      }
      if ((e.key === "Tab" && !e.shiftKey) || (e.key === "Enter" && !e.shiftKey)) {
        e.preventDefault();
        const selected = results[activeIndex];
        if (selected) insertMention(selected);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setMention(null);
        return;
      }
    }

    if (!modifiedEnter && onInterceptKey?.(e)) return;

    // Enter without popover = submit
    if (submitOnEnter && e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      if (!editorRef.current) return;
      const segments = serializeToSegments(editorRef.current);
      if (flattenSegments(segments).length > 0) {
        onSubmit(segments);
      }
      return;
    }

    // Backspace: check if we should delete an adjacent chip
    if (e.key === "Backspace") {
      const sel = window.getSelection();
      if (sel && sel.isCollapsed && sel.anchorNode) {
        const node = sel.anchorNode;
        const offset = sel.anchorOffset;

        if (node.nodeType === Node.TEXT_NODE && offset === 0) {
          const prev = node.previousSibling as HTMLElement | null;
          if (
            prev?.dataset?.mentionPath ||
            prev?.dataset?.slashCommand ||
            prev?.dataset?.diffCommentPath ||
            prev?.dataset?.mcpId ||
            prev?.dataset?.threadMentionId ||
            prev?.dataset?.selectionText !== undefined
          ) {
            e.preventDefault();
            removeChip(prev);
            return;
          }
        }

        if (node.nodeType === Node.ELEMENT_NODE && offset > 0) {
          const child = node.childNodes[offset - 1] as HTMLElement | undefined;
          if (
            child?.dataset?.mentionPath ||
            child?.dataset?.slashCommand ||
            child?.dataset?.diffCommentPath ||
            child?.dataset?.mcpId ||
            child?.dataset?.threadMentionId ||
            child?.dataset?.selectionText !== undefined
          ) {
            e.preventDefault();
            removeChip(child);
            return;
          }
        }
      }
    }
  }

  function removeChip(chip: Element) {
    undoHistory.edit(() => {
      chip.remove();
      notifyTextChange();
    });
  }

  function handleMouseDown(e: React.MouseEvent<HTMLDivElement>) {
    const button = (e.target as Element).closest?.("[data-chip-remove]");
    const chip = button?.closest(CHIP_SELECTOR);
    if (!chip || !e.currentTarget.contains(chip)) return;
    e.preventDefault();
    e.stopPropagation();
    removeChip(chip);
  }

  function handleClick(e: React.MouseEvent<HTMLDivElement>) {
    const button = (e.target as Element).closest?.("[data-chip-remove]");
    const chip = button?.closest(CHIP_SELECTOR);
    if (chip && e.currentTarget.contains(chip)) removeChip(chip);
    else checkMentionState();
  }

  function handlePaste(e: React.ClipboardEvent<HTMLDivElement>) {
    const plainPaste =
      plainPasteRequestedAtRef.current !== null &&
      performance.now() - plainPasteRequestedAtRef.current < 500;
    plainPasteRequestedAtRef.current = null;
    if (plainPaste) {
      e.preventDefault();
      insertPlainTextAtSelection(e.clipboardData.getData("text/plain"));
      return;
    }
    const imageFile =
      Array.from(e.clipboardData.files).find((f) => f.type.startsWith("image/")) ??
      (() => {
        for (const item of e.clipboardData.items) {
          if (item.type.startsWith("image/")) {
            return item.getAsFile();
          }
        }
        return null;
      })();

    if (imageFile && onPasteImage) {
      e.preventDefault();
      onPasteImage(imageFile);
      return;
    }

    e.preventDefault();
    const enableMcpIds: string[] = [];
    pasteTextAtSelection(e.clipboardData.getData("text/plain"), (fragment, text, editor, range) => {
      const pasteContext = inspectPasteContext(editor, range);
      const parsed = parsePastedTokens(text, {
        ...pasteContext,
        slashCommands,
        mcpMentions,
        pluginMentions,
        threadMentions,
        crewMentions,
      });
      enableMcpIds.push(...parsed.enableMcpServerIds);
      // Same <br> line breaks as restored drafts, so the serializer reads both alike.
      appendParsedPastePieces(fragment, parsed.pieces);
    });
    for (const id of enableMcpIds) {
      onMcpMentionSelect?.(id);
    }
  }

  const editorClassName = compact
    ? "poracode-mention-input poracode-mention-input--compact"
    : "poracode-mention-input";

  const liveRange = mention ? detectTriggerRange("@") : null;

  return (
    <div className="relative">
      <div
        ref={editorRef}
        contentEditable={!disabled}
        suppressContentEditableWarning
        role="textbox"
        tabIndex={0}
        aria-disabled={disabled || undefined}
        aria-describedby={props.ariaDescribedBy}
        aria-multiline="true"
        aria-controls={commandListId}
        aria-activedescendant={commandActiveDescendant}
        aria-placeholder={placeholder}
        data-placeholder={placeholder}
        className={editorClassName}
        onInput={handleInput}
        onCompositionStart={undoHistory.compositionStart}
        onCompositionEnd={undoHistory.compositionEnd}
        onKeyDown={handleKeyDown}
        onMouseDown={handleMouseDown}
        onPaste={handlePaste}
        onClick={handleClick}
        {...({ placeholder } as React.HTMLAttributes<HTMLDivElement>)}
      />
      {pluginIconTargets.map((target, index) =>
        createPortal(
          <PluginIcon pluginId={target.dataset.pluginIcon!} className="size-full" />,
          target,
          `${index}`,
        ),
      )}
      {selectionPreviewTargets.map((target, index) =>
        createPortal(
          <SelectionPreview text={target.parentElement?.dataset.selectionText ?? ""} />,
          target,
          `selection-${index}`,
        ),
      )}
      {mention && liveRange && results.length > 0 && (
        <MentionPopover
          results={results}
          activeIndex={activeIndex}
          editorEl={editorRef.current}
          mentionRange={liveRange}
          onSelect={insertMention}
          onActiveIndexChange={setActiveIndex}
          portalContainer={props.popoverPortalContainer ?? null}
        />
      )}
    </div>
  );
});
