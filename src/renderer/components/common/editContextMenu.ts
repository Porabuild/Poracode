import { toast } from "@heroui/react";
import { friendlyError } from "@/shared/messages";
import { readBridge } from "@/renderer/bridge";
import {
  hasAnyClientBridge,
  hasClientCapability,
  isBrowserClientRuntime,
} from "@/renderer/clientRuntime";
import type { PlatformName } from "@/renderer/commands/keybindingMatcher";
import {
  addSelectionToSideChat,
  sideChatAvailable,
} from "@/renderer/components/thread/SideChat/sideChatActions";
import { useAppStore } from "@/renderer/state/appStore";
import { useComposerInputInbox } from "@/renderer/state/composerInputInbox";
import { chatPullRequest, openChatPullRequest } from "@/renderer/utils/chatPullRequest";
import { openSystemBrowserUrl } from "@/renderer/utils/openSystemBrowserUrl";
import { getEditableController, type EditableEditController } from "./editableEditController";

/**
 * What a right-click can do. The host turns these into rows on the shared
 * context menu; this module only decides the actions and runs them.
 */
export type EditActionId =
  | "emoji"
  | "voice-input"
  | "undo"
  | "redo"
  | "cut"
  | "copy"
  | "paste"
  | "paste-plain"
  | "delete"
  | "select-all"
  | "clear"
  | "review-pr"
  | "open-in-app-browser"
  | "open-in-system-browser"
  | "copy-link"
  | "add-to-chat"
  | "add-to-side-chat";

export interface EditMenuAction {
  type: "action";
  id: EditActionId;
  enabled: boolean;
  /** True when a toggleable action (such as voice dictation) is currently active. */
  active?: boolean;
}

export interface EditMenuSeparator {
  type: "separator";
}

export type EditMenuModelEntry = EditMenuAction | EditMenuSeparator;

interface InputEditable {
  kind: "input";
  element: HTMLInputElement | HTMLTextAreaElement;
  start: number;
  end: number;
  direction: "forward" | "backward" | "none";
  hasSelection: boolean;
  selectedText: string;
  readOnly: boolean;
  password: boolean;
  hasText: boolean;
  controller: EditableEditController | null;
}

interface RichEditable {
  kind: "contenteditable";
  element: HTMLElement;
  range: Range | null;
  hasSelection: boolean;
  selectedText: string;
  readOnly: boolean;
  hasText: boolean;
  controller: EditableEditController | null;
}

type EditableTarget = InputEditable | RichEditable;

interface LinkTarget {
  url: string;
  reviewThreadId?: string;
  appBrowser: boolean;
  systemBrowser: boolean;
}

interface ThreadQuote {
  threadId: string;
  text: string;
}

interface PageSelection {
  text: string;
  range: Range | null;
}

export interface EditContextRequest {
  x: number;
  y: number;
  entries: EditMenuModelEntry[];
  editable: EditableTarget | null;
  link: LinkTarget | null;
  threadQuote: ThreadQuote | null;
  pageSelection: PageSelection | null;
  selectAllRoot: HTMLElement | null;
}

const TEXTUAL_INPUT_TYPES = new Set([
  "text",
  "search",
  "url",
  "tel",
  "password",
  "email",
  "number",
]);

const FOREIGN_SURFACE = ".monaco-editor, .xterm, webview";

const CHROME_CONTROL =
  "button, [role='button'], [role='tab'], [role='menuitem'], [role='option'], [role='switch'], [role='checkbox'], [role='radio']";

const TEXT_BLOCK =
  "pre, code, p, li, td, th, blockquote, h1, h2, h3, h4, h5, h6, [data-chat-virtual-row]";

function detectEditPlatform(): PlatformName | "unknown" {
  const datasetPlatform = document.documentElement.dataset.platform;
  if (datasetPlatform === "darwin" || datasetPlatform === "win32" || datasetPlatform === "linux") {
    return datasetPlatform;
  }
  if (datasetPlatform && datasetPlatform !== "unknown") return "unknown";
  const navPlatform = navigator.platform ?? "";
  if (/Mac|iPhone|iPad/i.test(navPlatform)) return "darwin";
  if (/Linux/i.test(navPlatform)) return "linux";
  if (/Win/i.test(navPlatform)) return "win32";
  return "unknown";
}

/** Resolves the active OS for edit-menu shortcut labels and keybinding lookup. */
export function resolveEditPlatform(): PlatformName {
  const detected = detectEditPlatform();
  return detected === "unknown" ? "win32" : detected;
}

function eventElement(event: MouseEvent): HTMLElement | null {
  const target = event.target;
  if (target instanceof HTMLElement) return target;
  if (target instanceof Node) return target.parentElement;
  return null;
}

function isSelectable(element: HTMLElement): boolean {
  const style = window.getComputedStyle(element);
  const webkit = (style as CSSStyleDeclaration & { webkitUserSelect?: string }).webkitUserSelect;
  return (style.userSelect || webkit || "") !== "none";
}

function isTextField(element: HTMLElement): element is HTMLInputElement | HTMLTextAreaElement {
  if (element instanceof HTMLTextAreaElement) return !element.disabled;
  if (!(element instanceof HTMLInputElement)) return false;
  return TEXTUAL_INPUT_TYPES.has(element.type) && !element.disabled;
}

function findEditable(element: HTMLElement): HTMLElement | null {
  const field = element.closest<HTMLElement>(
    "textarea, input, [contenteditable='true'], [contenteditable='plaintext-only']",
  );
  if (!field) return null;
  if (field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement) {
    return isTextField(field) ? field : null;
  }
  return field;
}

function isEditableMutable(editable: EditableTarget): boolean {
  if (editable.readOnly || !editable.element.isConnected) return false;
  if (editable.kind === "input") {
    return !editable.element.disabled && !editable.element.readOnly;
  }
  return (
    editable.element.getAttribute("contenteditable") !== "false" &&
    editable.element.getAttribute("aria-disabled") !== "true" &&
    editable.element.getAttribute("aria-readonly") !== "true"
  );
}

function readInputSelection(element: HTMLInputElement | HTMLTextAreaElement): {
  start: number;
  end: number;
  direction: "forward" | "backward" | "none";
  hasSelection: boolean;
  text: string;
} {
  try {
    const start = element.selectionStart ?? 0;
    const end = element.selectionEnd ?? 0;
    const direction = element.selectionDirection ?? "none";
    const hasSelection = start !== end;
    const text =
      element instanceof HTMLInputElement && element.type === "password"
        ? ""
        : element.value.slice(Math.min(start, end), Math.max(start, end));
    return { start, end, direction, hasSelection, text };
  } catch {
    return { start: 0, end: 0, direction: "none", hasSelection: false, text: "" };
  }
}

function snapshotEditable(element: HTMLElement): EditableTarget | null {
  const controller = getEditableController(element);
  if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) {
    const selection = readInputSelection(element);
    return {
      kind: "input",
      element,
      start: selection.start,
      end: selection.end,
      direction: selection.direction,
      hasSelection: selection.hasSelection,
      selectedText: selection.text,
      readOnly: element.readOnly,
      password: element instanceof HTMLInputElement && element.type === "password",
      hasText: element.value.length > 0,
      controller,
    };
  }

  const selection = window.getSelection();
  const rawRange = selection && selection.rangeCount > 0 ? selection.getRangeAt(0) : null;
  const inside =
    rawRange !== null &&
    element.contains(rawRange.startContainer) &&
    element.contains(rawRange.endContainer);
  const range = inside ? rawRange.cloneRange() : null;
  const selectedText = inside && selection ? selection.toString() : "";
  return {
    kind: "contenteditable",
    element,
    range,
    hasSelection: Boolean(range && !range.collapsed) || selectedText.length > 0,
    selectedText,
    readOnly:
      element.getAttribute("aria-disabled") === "true" ||
      element.getAttribute("aria-readonly") === "true",
    hasText: controller ? controller.hasContent() : (element.textContent ?? "").trim().length > 0,
    controller,
  };
}

function bridgeHas(name: string): boolean {
  if (!hasAnyClientBridge()) return false;
  try {
    const bridge = readBridge() as unknown as Record<string, unknown>;
    return typeof bridge[name] === "function";
  } catch {
    return false;
  }
}

function supportsOsEmojiPanel(): boolean {
  if (!hasClientCapability("nativeShell") || !bridgeHas("showEmojiPanel")) return false;
  const platform = detectEditPlatform();
  return platform === "darwin" || platform === "win32";
}

function canRunHistory(editable: EditableTarget, command: "undo" | "redo"): boolean {
  if (editable.readOnly) return false;
  if (editable.controller) {
    return command === "undo" ? editable.controller.canUndo() : editable.controller.canRedo();
  }
  if (typeof document.queryCommandEnabled !== "function") return false;
  try {
    if (document.activeElement !== editable.element) return false;
    return document.queryCommandEnabled(command);
  } catch {
    return false;
  }
}

function findLink(element: HTMLElement): LinkTarget | null {
  const anchor = element.closest("a[href]");
  if (!(anchor instanceof HTMLAnchorElement)) return null;
  const raw = anchor.getAttribute("href")?.trim() ?? "";
  if (!/^(https?:|mailto:)/i.test(raw)) return null;
  let url: URL;
  try {
    url = new URL(anchor.href);
  } catch {
    return null;
  }
  const http = url.protocol === "http:" || url.protocol === "https:";
  const threadId = anchor.dataset.chatLink;
  return {
    url: anchor.href || raw,
    ...(threadId !== undefined && chatPullRequest(url, threadId)
      ? { reviewThreadId: threadId }
      : {}),
    appBrowser: http && hasClientCapability("nativeBrowserWebContents"),
    systemBrowser: bridgeHas(isBrowserClientRuntime() ? "openExternal" : "openExternalNative"),
  };
}

function threadQuoteFor(element: HTMLElement, editable: HTMLElement | null): ThreadQuote | null {
  if (editable) return null;
  const selection = window.getSelection();
  const text = selection && !selection.isCollapsed ? selection.toString().trim() : "";
  if (!text) return null;
  const pane = element.closest<HTMLElement>("[data-thread-id]");
  if (!pane || !selection?.anchorNode || !selection.focusNode) return null;
  if (!pane.contains(selection.anchorNode) || !pane.contains(selection.focusNode)) return null;
  const threadId = pane.getAttribute("data-thread-id");
  if (!threadId) return null;
  return { threadId, text };
}

function canAddToSideChat(threadId: string): boolean {
  const thread = useAppStore.getState().threads.find((item) => item.id === threadId);
  return (
    !!thread &&
    thread.presentationMode === "gui" &&
    hasClientCapability("nativeShell") &&
    sideChatAvailable(threadId, thread.presentationMode)
  );
}

function pageSelectionOutside(editable: HTMLElement | null): PageSelection | null {
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return null;
  const text = selection.toString();
  if (!text) return null;
  if (editable && selection.anchorNode && editable.contains(selection.anchorNode)) return null;
  return { text, range: selection.getRangeAt(0).cloneRange() };
}

function textBlock(element: HTMLElement): HTMLElement | null {
  if (!isSelectable(element)) return null;
  const block = element.closest<HTMLElement>(TEXT_BLOCK) ?? element;
  if (
    block === document.body ||
    block === document.documentElement ||
    block.id === "root" ||
    block.classList.contains("poracode-shell")
  ) {
    return null;
  }
  if (!(block.textContent ?? "").trim()) return null;
  return block;
}

function action(
  id: EditActionId,
  enabled: boolean,
  options?: { active?: boolean },
): EditMenuAction {
  return {
    type: "action",
    id,
    enabled,
    ...(options?.active !== undefined ? { active: options.active } : {}),
  };
}

function joinGroups(groups: readonly EditMenuAction[][]): EditMenuModelEntry[] {
  const present = groups.filter((group) => group.length > 0);
  const entries: EditMenuModelEntry[] = [];
  present.forEach((group, index) => {
    if (index > 0) entries.push({ type: "separator" });
    entries.push(...group);
  });
  return entries;
}

function editableMenuGroups(editable: EditableTarget): EditMenuAction[][] {
  const canChange = !editable.readOnly;
  const canCopy =
    editable.selectedText.length > 0 && !(editable.kind === "input" && editable.password);

  const inputHelpers: EditMenuAction[] = [];
  if (canChange) {
    if (supportsOsEmojiPanel()) {
      inputHelpers.push(action("emoji", true));
    }
    if (editable.controller?.voiceInput?.canToggle()) {
      inputHelpers.push(
        action("voice-input", true, {
          active: editable.controller.voiceInput.isActive(),
        }),
      );
    }
  }

  const history: EditMenuAction[] = [
    action("undo", canRunHistory(editable, "undo")),
    action("redo", canRunHistory(editable, "redo")),
  ];

  const clipboard: EditMenuAction[] = [
    action("cut", canChange && canCopy),
    action("copy", canCopy),
    action("paste", canChange),
    ...(editable.kind === "contenteditable" ? [action("paste-plain", canChange)] : []),
    action("delete", canChange && editable.hasSelection),
  ];

  const selection: EditMenuAction[] = [
    action("select-all", editable.hasText),
    ...(canChange ? [action("clear", editable.hasText)] : []),
  ];

  return [inputHelpers, history, clipboard, selection];
}

function pageEditingActions(request: {
  pageSelection: PageSelection | null;
  selectAllRoot: HTMLElement | null;
}): EditMenuAction[] {
  if (!request.selectAllRoot && !request.pageSelection) return [];
  return [
    action("cut", false),
    action("copy", (request.pageSelection?.text.length ?? 0) > 0),
    action("paste", false),
    action("select-all", request.selectAllRoot !== null),
  ];
}

function linkActions(link: LinkTarget | null): EditMenuAction[] {
  if (!link) return [];
  const items: EditMenuAction[] = [];
  if (link.reviewThreadId !== undefined) items.push(action("review-pr", true));
  if (link.appBrowser) items.push(action("open-in-app-browser", true));
  if (link.systemBrowser) items.push(action("open-in-system-browser", true));
  items.push(action("copy-link", true));
  return items;
}

function quoteActions(quote: ThreadQuote | null): EditMenuAction[] {
  if (!quote) return [];
  const items = [action("add-to-chat", true)];
  if (canAddToSideChat(quote.threadId)) items.push(action("add-to-side-chat", true));
  return items;
}

function hasEnabledAction(entries: readonly EditMenuModelEntry[]): boolean {
  return entries.some((entry) => entry.type === "action" && entry.enabled);
}

/**
 * Describes the menu for this right-click, or null when the target should keep
 * its own menu (or has nothing to copy, edit, or open).
 */
export function resolveEditContextMenu(event: MouseEvent): EditContextRequest | null {
  if (event.defaultPrevented) return null;
  const element = eventElement(event);
  if (!element || element.closest(FOREIGN_SURFACE)) return null;

  const editableHost = findEditable(element);
  const editable = editableHost ? snapshotEditable(editableHost) : null;
  const link = findLink(element);
  const threadQuote = threadQuoteFor(element, editableHost);
  const pageSelection = pageSelectionOutside(editableHost);
  const selectAllRoot = editableHost ? null : textBlock(element);
  const chrome = element.closest(CHROME_CONTROL);

  if (!editable && !link && !threadQuote && chrome && !pageSelection) return null;
  if (!editable && !link && !threadQuote && !selectAllRoot && !pageSelection) return null;

  const extraGroups = [linkActions(link), quoteActions(threadQuote)];
  const entries = editable
    ? joinGroups([...editableMenuGroups(editable), ...extraGroups])
    : (() => {
        const pageEditing = pageEditingActions({ pageSelection, selectAllRoot });
        const usefulEditing = pageEditing.some((entry) => entry.enabled) ? pageEditing : [];
        return joinGroups([...extraGroups, usefulEditing]);
      })();

  if (!hasEnabledAction(entries)) return null;

  return {
    x: event.clientX,
    y: event.clientY,
    entries,
    editable,
    link,
    threadQuote,
    pageSelection,
    selectAllRoot,
  };
}

function runCommand(
  command: "undo" | "redo" | "cut" | "copy" | "paste" | "delete" | "selectAll",
): boolean {
  try {
    return document.execCommand(command);
  } catch {
    return false;
  }
}

async function writeClipboard(text: string): Promise<void> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return;
    }
  } catch {
    // Fall through to the hidden field. Electron sometimes refuses writeText
    // when the document is not the focused window.
  }
  const field = document.createElement("textarea");
  field.value = text;
  field.setAttribute("readonly", "");
  field.style.position = "fixed";
  field.style.top = "0";
  field.style.left = "0";
  field.style.opacity = "0";
  document.body.appendChild(field);
  field.focus();
  field.select();
  try {
    document.execCommand("copy");
  } catch {
    // The clipboard is unavailable. The command is a no-op.
  }
  field.remove();
}

async function readClipboard(): Promise<string> {
  try {
    if (navigator.clipboard?.readText) return await navigator.clipboard.readText();
  } catch {
    return "";
  }
  return "";
}

function inputValueSetter(element: HTMLInputElement | HTMLTextAreaElement) {
  const prototype = Object.getPrototypeOf(element) as object;
  return Object.getOwnPropertyDescriptor(prototype, "value")?.set;
}

function replaceInputRange(
  element: HTMLInputElement | HTMLTextAreaElement,
  start: number,
  end: number,
  insert: string,
): void {
  const next = element.value.slice(0, start) + insert + element.value.slice(end);
  const setter = inputValueSetter(element);
  if (setter) setter.call(element, next);
  else element.value = next;
  element.dispatchEvent(new Event("input", { bubbles: true }));
  const caret = start + insert.length;
  try {
    element.setSelectionRange(caret, caret);
  } catch {
    // number and email inputs reject a restored range
  }
}

function selectAllInput(element: HTMLInputElement | HTMLTextAreaElement): void {
  element.focus();
  try {
    element.setSelectionRange(0, element.value.length);
  } catch {
    element.select();
  }
}

function selectElementContents(element: HTMLElement): void {
  const range = document.createRange();
  range.selectNodeContents(element);
  const selection = window.getSelection();
  if (!selection) return;
  selection.removeAllRanges();
  selection.addRange(range);
}

/**
 * Ensures `window.getSelection()` holds a range fully contained inside `element`.
 * If the current selection is absent or points outside `element`, collapses a caret
 * at the end of `element` so callers never mutate external DOM.
 */
function ensureSelectionInEditable(element: HTMLElement): Range | null {
  const selection = window.getSelection();
  if (!selection) return null;
  if (selection.rangeCount > 0) {
    const existing = selection.getRangeAt(0);
    if (element.contains(existing.startContainer) && element.contains(existing.endContainer)) {
      return existing;
    }
  }
  const range = document.createRange();
  range.selectNodeContents(element);
  range.collapse(false);
  selection.removeAllRanges();
  selection.addRange(range);
  return range;
}

function restoreEditable(editable: EditableTarget): void {
  if (editable.kind === "input") {
    editable.element.focus();
    try {
      editable.element.setSelectionRange(editable.start, editable.end, editable.direction);
    } catch {
      // number and email inputs keep the browser's own caret
    }
    return;
  }
  editable.element.focus();
  if (!editable.range) return;
  const selection = window.getSelection();
  if (!selection) return;
  selection.removeAllRanges();
  try {
    selection.addRange(editable.range);
  } catch {
    // The range was detached while the menu was open.
  }
}

function restorePageSelection(selection: PageSelection | null): void {
  if (!selection?.range) return;
  const live = window.getSelection();
  if (!live) return;
  live.removeAllRanges();
  try {
    live.addRange(selection.range);
  } catch {
    // The quoted range no longer points at live text.
  }
}

function copyText(text: string, restore: () => void): void {
  if (!text) return;
  restore();
  if (!runCommand("copy")) void writeClipboard(text);
}

function undoOrRedoEditable(editable: EditableTarget, actionName: "undo" | "redo"): void {
  if (!isEditableMutable(editable)) return;
  if (editable.controller) {
    editable.element.focus();
    if (actionName === "undo") editable.controller.undo();
    else editable.controller.redo();
    return;
  }
  restoreEditable(editable);
  runCommand(actionName);
}

function cutEditable(editable: EditableTarget): void {
  if (!isEditableMutable(editable)) return;
  if (editable.kind === "input" && editable.password) return;
  const text = editable.selectedText;
  if (!text) return;
  restoreEditable(editable);
  if (runCommand("cut")) return;
  void writeClipboard(text);
  if (editable.kind === "input") {
    replaceInputRange(editable.element, editable.start, editable.end, "");
    return;
  }
  if (!editable.range) return;
  if (editable.controller) {
    editable.controller.deleteSelection(editable.range);
    return;
  }
  const hostText = editable.element.textContent ?? "";
  if (!hostText.includes(text)) return;
  try {
    editable.range.deleteContents();
    editable.element.dispatchEvent(
      new InputEvent("input", { bubbles: true, inputType: "deleteByCut" }),
    );
  } catch {
    // The editor already consumed the range.
  }
}

function pasteEditable(editable: EditableTarget): void {
  if (!isEditableMutable(editable)) return;
  restoreEditable(editable);
  if (editable.kind === "contenteditable") {
    ensureSelectionInEditable(editable.element);
    const before = editable.element.innerHTML;
    if (runCommand("paste")) return;
    void readClipboard().then((text) => {
      if (!text || !isEditableMutable(editable) || editable.element.innerHTML !== before) return;
      restoreEditable(editable);
      ensureSelectionInEditable(editable.element);
      const clipboardData = new DataTransfer();
      clipboardData.setData("text/plain", text);
      const paste = new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData });
      if (editable.element.dispatchEvent(paste)) document.execCommand("insertText", false, text);
    });
    return;
  }
  const before = editable.element.value;
  if (runCommand("paste") || editable.element.value !== before) return;
  void readClipboard().then((text) => {
    if (!text || !isEditableMutable(editable) || editable.element.value !== before) return;
    restoreEditable(editable);
    replaceInputRange(editable.element, editable.start, editable.end, text);
  });
}

function pastePlainTextEditable(editable: EditableTarget): void {
  if (!isEditableMutable(editable)) return;
  restoreEditable(editable);
  if (editable.kind === "contenteditable") {
    const before = editable.element.innerHTML;
    void readClipboard().then((text) => {
      if (!text || !isEditableMutable(editable) || editable.element.innerHTML !== before) return;
      restoreEditable(editable);
      if (editable.controller) {
        editable.controller.pastePlainText(text);
        return;
      }
      const range = ensureSelectionInEditable(editable.element);
      if (!range) return;
      if (document.execCommand("insertText", false, text)) return;
      const selection = window.getSelection();
      if (!selection) return;
      range.deleteContents();
      const node = document.createTextNode(text);
      range.insertNode(node);
      range.setStartAfter(node);
      range.collapse(true);
      selection.removeAllRanges();
      selection.addRange(range);
      editable.element.dispatchEvent(
        new InputEvent("input", { bubbles: true, inputType: "insertFromPaste" }),
      );
    });
    return;
  }
  const before = editable.element.value;
  void readClipboard().then((text) => {
    if (!text || !isEditableMutable(editable) || editable.element.value !== before) return;
    restoreEditable(editable);
    replaceInputRange(editable.element, editable.start, editable.end, text);
  });
}

function deleteSelectionEditable(editable: EditableTarget): void {
  if (!isEditableMutable(editable) || !editable.hasSelection) return;
  if (editable.kind === "input") {
    restoreEditable(editable);
    const before = editable.element.value;
    if (runCommand("delete") && editable.element.value !== before) return;
    replaceInputRange(editable.element, editable.start, editable.end, "");
    return;
  }
  restoreEditable(editable);
  if (editable.controller && editable.range) {
    editable.controller.deleteSelection(editable.range);
    return;
  }
  const before = editable.element.innerHTML;
  if (runCommand("delete") && editable.element.innerHTML !== before) return;
  if (!editable.range) return;
  try {
    editable.range.deleteContents();
    editable.element.dispatchEvent(
      new InputEvent("input", { bubbles: true, inputType: "deleteContentBackward" }),
    );
  } catch {
    // The range was detached while the menu was open.
  }
}

function clearEditable(editable: EditableTarget): void {
  if (!isEditableMutable(editable) || !editable.hasText) return;
  if (editable.controller) {
    editable.element.focus();
    editable.controller.clear();
    return;
  }
  if (editable.kind === "input") {
    selectAllInput(editable.element);
    if (runCommand("delete") && editable.element.value.length === 0) return;
    replaceInputRange(editable.element, 0, editable.element.value.length, "");
    return;
  }
  editable.element.focus();
  selectElementContents(editable.element);
  if (runCommand("delete") && !(editable.element.textContent ?? "").trim()) return;
  editable.element.replaceChildren();
  editable.element.dispatchEvent(
    new InputEvent("input", { bubbles: true, inputType: "deleteContentBackward" }),
  );
}

function openEmojiPanel(editable: EditableTarget): void {
  if (!isEditableMutable(editable) || !supportsOsEmojiPanel()) return;
  restoreEditable(editable);
  void readBridge()
    .showEmojiPanel()
    .catch((error: unknown) => {
      toast.danger(friendlyError(error));
    });
}

function toggleVoiceInput(editable: EditableTarget): void {
  if (!isEditableMutable(editable)) return;
  restoreEditable(editable);
  editable.controller?.voiceInput?.toggle();
}

function selectAll(request: EditContextRequest): void {
  const editable = request.editable;
  if (editable?.kind === "input") {
    selectAllInput(editable.element);
    return;
  }
  if (editable) {
    editable.element.focus();
    if (!runCommand("selectAll")) {
      selectElementContents(editable.element);
    }
    return;
  }
  if (!request.selectAllRoot) return;
  selectElementContents(request.selectAllRoot);
}

function openInAppBrowser(url: string): void {
  void readBridge()
    .browserCreateTab({ url, activate: true, reveal: true })
    .catch((error: unknown) => {
      toast.danger(friendlyError(error));
    });
}

function openInSystemBrowser(url: string): void {
  void openSystemBrowserUrl(url).catch((error: unknown) => {
    toast.danger(friendlyError(error));
  });
}

function addSelectionToChat(quote: ThreadQuote): void {
  useComposerInputInbox
    .getState()
    .enqueue(quote.threadId, [{ kind: "text", content: quote.text, selection: true }]);
  useAppStore.getState().requestComposerFocus(quote.threadId);
}

/** Runs a menu action against the snapshot taken when the menu opened. */
export function runEditContextAction(id: string, request: EditContextRequest): void {
  switch (id) {
    case "emoji":
      if (request.editable) openEmojiPanel(request.editable);
      return;
    case "voice-input":
      if (request.editable) toggleVoiceInput(request.editable);
      return;
    case "undo":
      if (request.editable) undoOrRedoEditable(request.editable, "undo");
      return;
    case "redo":
      if (request.editable) undoOrRedoEditable(request.editable, "redo");
      return;
    case "cut":
      if (request.editable) cutEditable(request.editable);
      return;
    case "copy":
      if (request.editable) {
        copyText(request.editable.selectedText, () => restoreEditable(request.editable!));
        return;
      }
      copyText(request.pageSelection?.text ?? "", () =>
        restorePageSelection(request.pageSelection),
      );
      return;
    case "paste":
      if (request.editable) pasteEditable(request.editable);
      return;
    case "paste-plain":
      if (request.editable) pastePlainTextEditable(request.editable);
      return;
    case "delete":
      if (request.editable) deleteSelectionEditable(request.editable);
      return;
    case "select-all":
      selectAll(request);
      return;
    case "clear":
      if (request.editable) clearEditable(request.editable);
      return;
    case "review-pr":
      if (request.link?.reviewThreadId !== undefined)
        openChatPullRequest(new URL(request.link.url), request.link.reviewThreadId);
      return;
    case "open-in-app-browser":
      if (request.link?.appBrowser) openInAppBrowser(request.link.url);
      return;
    case "open-in-system-browser":
      if (request.link?.systemBrowser) openInSystemBrowser(request.link.url);
      return;
    case "copy-link":
      if (request.link) void writeClipboard(request.link.url);
      return;
    case "add-to-chat":
      if (request.threadQuote) addSelectionToChat(request.threadQuote);
      return;
    case "add-to-side-chat":
      if (request.threadQuote)
        void addSelectionToSideChat(request.threadQuote.threadId, request.threadQuote.text).catch(
          (error: unknown) => toast.danger(friendlyError(error)),
        );
      return;
    default:
      return;
  }
}
