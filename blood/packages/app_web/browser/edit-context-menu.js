// Browser adapter for the shared Blood edit context menu.
// Runs in bubble phase and checks `event.defaultPrevented` so entity-row holds
// owned by `compact.js` take precedence without altering `compact.js`.
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

const TEXTUAL_INPUT_TYPES = new Set([
  "text",
  "search",
  "url",
  "tel",
  "password",
  "email",
  "number",
]);
const ALLOWED_LINK_SCHEMES = ["http:", "https:", "mailto:"];
const MAX_EFFECT_BYTES = 4 * 1024 * 1024;
const MAX_DRAIN_PASSES = 4;

export function editMenuPort(exports, handle, guard, reserve) {
  function transfer(bytes, callback) {
    return guard(() => {
      const ptr = reserve(Math.max(1, bytes.byteLength));
      const buffer = () => new Uint8Array(exports.memory.buffer, ptr, bytes.byteLength);
      if (bytes.byteLength > 0) buffer().set(bytes);
      try {
        return callback(ptr, bytes.byteLength);
      } finally {
        if (bytes.byteLength > 0) buffer().fill(0);
      }
    });
  }
  return {
    open(input) {
      return !!transfer(encoder.encode(JSON.stringify(input)), (ptr, n) =>
        exports.poracode_edit_menu_open(handle, ptr, n),
      );
    },
    run(actionId) {
      return !!transfer(encoder.encode(String(actionId ?? "")), (ptr, n) =>
        exports.poracode_edit_menu_run(handle, ptr, n),
      );
    },
    effects() {
      return guard(() => {
        const needed = exports.poracode_edit_menu_effects(handle, 0, 0) >>> 0;
        if (!needed || needed > MAX_EFFECT_BYTES) return [];
        const ptr = reserve(needed);
        const written = exports.poracode_edit_menu_effects(handle, ptr, needed) >>> 0;
        if (!written || written > needed) return [];
        const slice = new Uint8Array(exports.memory.buffer, ptr, written);
        try {
          const parsed = JSON.parse(decoder.decode(slice));
          return Array.isArray(parsed) ? parsed : [];
        } finally {
          slice.fill(0);
        }
      });
    },
    complete(kind, ticket, ok, data = "") {
      const raw = typeof data === "string" ? data : JSON.stringify(data);
      return !!transfer(encoder.encode(raw), (ptr, n) =>
        exports.poracode_edit_menu_complete(handle, kind >>> 0, BigInt(ticket), ok ? 1 : 0, ptr, n),
      );
    },
  };
}

export function createEditMenuState() {
  return {
    generation: 0,
    nextKey: 1,
    activeEditable: null,
    closed: false,
    elements: new Map(),
    handles: new Map(),
  };
}

function clearMenuState(state) {
  state.activeEditable = null;
  state.elements.clear();
  state.handles.clear();
}

function retainElement(state, el) {
  const key = `ea-el-${state.generation}-${state.nextKey++}`;
  state.elements.set(key, el);
  return key;
}

function safeHrefSupported(raw) {
  const trimmed = String(raw ?? "")
    .trim()
    .toLowerCase();
  return ALLOWED_LINK_SCHEMES.some((scheme) => trimmed.startsWith(scheme));
}

function hasAsciiControlChar(text) {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function resolveAllowedSystemUrl(url) {
  const raw = String(url ?? "");
  if (hasAsciiControlChar(raw)) return null;
  try {
    const parsed = new URL(raw);
    const protocol = parsed.protocol.toLowerCase();
    if (!ALLOWED_LINK_SCHEMES.includes(protocol)) return null;
    if ((protocol === "http:" || protocol === "https:") && !parsed.hostname) return null;
    return parsed.href;
  } catch {
    return null;
  }
}

function trySetSelectionRange(el, start, end, direction) {
  try {
    el?.setSelectionRange?.(start, end, direction);
  } catch {
    // Some textual input types (e.g. email/number) throw InvalidStateError.
  }
}

function currentLiveEditable(state) {
  if (!state?.activeEditable) return null;
  const { key, kind } = state.activeEditable;
  return snapshotLiveEditable(state.elements.get(key), key, kind);
}

function findEditable(target) {
  let node = target;
  while (node) {
    const tag = String(node.tagName ?? "").toLowerCase();
    if (tag === "textarea") {
      if (node.disabled) return null;
      return { kind: "input", fieldKind: "textarea", inputType: "textarea", el: node };
    }
    if (tag === "input") {
      const inputType = String(node.type || "text").toLowerCase();
      if (node.disabled || !TEXTUAL_INPUT_TYPES.has(inputType)) return null;
      return { kind: "input", fieldKind: "input", inputType, el: node };
    }
    const ce = node.getAttribute?.("contenteditable");
    if (ce === "" || ce === "true" || ce === "plaintext-only") {
      return {
        kind: "contenteditable",
        fieldKind: "contenteditable",
        inputType: "text",
        contenteditable: ce === "plaintext-only" ? "plaintext-only" : "true",
        el: node,
      };
    }
    node = node.parentElement ?? node.parentNode ?? null;
  }
  return null;
}

function findLink(target) {
  let node = target;
  while (node) {
    if (String(node.tagName ?? "").toLowerCase() === "a") {
      const rawHref = node.getAttribute?.("href") ?? "";
      if (safeHrefSupported(rawHref)) {
        return { raw_href: rawHref, resolved_href: node.href || "" };
      }
      return null;
    }
    node = node.parentElement ?? null;
  }
  return null;
}

function nodeContains(container, node) {
  if (!container || !node) return false;
  if (container === node) return true;
  if (typeof container.contains === "function") return container.contains(node);
  return false;
}

function utf16OffsetWithin(root, targetNode, targetOffset) {
  if (!root || !targetNode) return 0;
  if (targetNode === root && targetOffset === 0) return 0;
  if (typeof document !== "undefined" && typeof document.createRange === "function") {
    try {
      const probe = document.createRange();
      probe.setStart(root, 0);
      probe.setEnd(targetNode, targetOffset);
      return probe.toString().length;
    } catch {
      // Fallback below for synthetic test nodes without Range support.
    }
  }
  return Math.max(0, targetOffset | 0);
}

function setRichRangeByUtf16(el, start, end) {
  const doc = el?.ownerDocument ?? globalThis.document;
  const sel = doc?.getSelection?.();
  if (!el || !sel || typeof doc?.createRange !== "function") return false;
  const targetStart = Math.max(0, start | 0);
  const targetEnd = Math.max(targetStart, end | 0);
  const walker = doc.createTreeWalker?.(el, 4 /* NodeFilter.SHOW_TEXT */);
  const range = doc.createRange();
  let seen = 0;
  let startSet = false;
  let endSet = false;
  let lastText = null;
  for (let node = walker?.nextNode(); node; node = walker.nextNode()) {
    lastText = node;
    const len = (node.nodeValue ?? "").length;
    if (!startSet && targetStart <= seen + len) {
      range.setStart(node, Math.max(0, targetStart - seen));
      startSet = true;
    }
    if (!endSet && targetEnd <= seen + len) {
      range.setEnd(node, Math.max(0, targetEnd - seen));
      endSet = true;
      break;
    }
    seen += len;
  }
  if (!startSet) {
    if (lastText) range.setStart(lastText, (lastText.nodeValue ?? "").length);
    else range.setStart(el, 0);
  }
  if (!endSet) {
    if (lastText) range.setEnd(lastText, (lastText.nodeValue ?? "").length);
    else range.setEnd(el, 0);
  }
  sel.removeAllRanges?.();
  sel.addRange?.(range);
  return true;
}

function queryCommand(doc, command) {
  try {
    return typeof doc?.queryCommandEnabled === "function"
      ? { available: true, enabled: !!doc.queryCommandEnabled(command) }
      : { available: false, enabled: false };
  } catch {
    return { available: false, enabled: false };
  }
}

function snapshotLiveEditable(el, key, fallbackKind) {
  if (!el) return null;
  const doc = el.ownerDocument ?? globalThis.document;
  if (fallbackKind === "input") {
    return {
      key,
      kind: "input",
      field_kind: String(el.tagName ?? "input").toLowerCase() === "textarea" ? "textarea" : "input",
      input_type: String(el.type || "text").toLowerCase(),
      value: String(el.value ?? ""),
      html: "",
      connected: el.isConnected !== false,
      disabled: !!el.disabled,
      read_only: !!el.readOnly,
      aria_disabled: false,
      aria_readonly: false,
      contenteditable: "true",
      start: el.selectionStart ?? 0,
      end: el.selectionEnd ?? 0,
      direction: el.selectionDirection || "none",
      selection_inside: true,
      focused: doc?.activeElement === el,
    };
  }
  const sel = doc?.getSelection?.();
  const range = sel && sel.rangeCount > 0 ? sel.getRangeAt(0) : null;
  const inside = !!(
    range &&
    nodeContains(el, range.startContainer) &&
    nodeContains(el, range.endContainer)
  );
  const ce = el.getAttribute?.("contenteditable");
  return {
    key,
    kind: "contenteditable",
    field_kind: "contenteditable",
    input_type: "text",
    value: String(el.textContent ?? ""),
    html: String(el.innerHTML ?? ""),
    connected: el.isConnected !== false,
    disabled: false,
    read_only: false,
    aria_disabled: el.getAttribute?.("aria-disabled") === "true",
    aria_readonly: el.getAttribute?.("aria-readonly") === "true",
    contenteditable: ce === "plaintext-only" ? "plaintext-only" : ce === "false" ? "false" : "true",
    start: inside ? utf16OffsetWithin(el, range.startContainer, range.startOffset) : 0,
    end: inside ? utf16OffsetWithin(el, range.endContainer, range.endOffset) : 0,
    direction: "none",
    selection_inside: inside,
    focused: doc?.activeElement === el,
  };
}

export function captureEditContext(event, surface, state, options = {}) {
  if (!event || event.defaultPrevented || !event.target) return null;
  if (surface && typeof surface.contains === "function" && !surface.contains(event.target)) {
    return null;
  }
  clearMenuState(state);
  const generation = ++state.generation;
  const doc = event.target.ownerDocument ?? globalThis.document;
  const win = doc?.defaultView ?? globalThis.window;
  const target = event.target;
  const editableHit = findEditable(target);
  const link = findLink(target);
  const sel = doc?.getSelection?.() ?? null;
  const range = sel && sel.rangeCount > 0 ? sel.getRangeAt(0) : null;
  const selectionText = sel ? String(sel.toString?.() ?? "") : "";
  const anchorInsideEditable = !!(
    editableHit &&
    sel?.anchorNode &&
    nodeContains(editableHit.el, sel.anchorNode)
  );
  const endInsideEditable = !!(
    editableHit &&
    range?.endContainer &&
    nodeContains(editableHit.el, range.endContainer)
  );
  const threadEl = target.closest?.("[data-thread-pane-id]") ?? null;
  const threadPaneId = threadEl?.getAttribute?.("data-thread-pane-id") ?? "";
  const anchorInsideThread = !!(
    threadEl &&
    sel?.anchorNode &&
    nodeContains(threadEl, sel.anchorNode)
  );
  const focusInsideThread = !!(threadEl && sel?.focusNode && nodeContains(threadEl, sel.focusNode));
  const computed = win?.getComputedStyle?.(target) ?? {};
  const textBlock = editableHit
    ? null
    : (target.closest?.("[data-select-all-root], p, pre, blockquote, article") ?? null);
  const chromeControl = !!(
    target.closest?.("button, [role='button'], [role='menuitem']") &&
    !editableHit &&
    !link
  );
  let pageSelectionHandle = "";
  if (range && selectionText && !(editableHit && anchorInsideEditable)) {
    pageSelectionHandle = `ea-range-${generation}`;
    state.handles.set(pageSelectionHandle, { generation, range: range.cloneRange?.() ?? range });
  }
  let selectAllRootHandle = "";
  const textBlockIsRoot =
    !textBlock || textBlock === doc?.body || textBlock === doc?.documentElement;
  if (!editableHit && !textBlockIsRoot) {
    selectAllRootHandle = `ea-root-${generation}`;
    state.handles.set(selectAllRootHandle, { generation, node: textBlock });
  }
  let editable = null;
  if (editableHit) {
    const key = retainElement(state, editableHit.el);
    state.activeEditable = { key, kind: editableHit.kind };
    const undo = queryCommand(doc, "undo");
    const redo = queryCommand(doc, "redo");
    const controller = options.controllers?.get?.(editableHit.el)?.snapshot?.() ?? null;
    const isInput = editableHit.kind === "input";
    editable = {
      key,
      kind: editableHit.kind,
      field_kind: editableHit.fieldKind,
      input_type: editableHit.inputType,
      value: isInput ? String(editableHit.el.value ?? "") : "",
      text: isInput ? "" : String(editableHit.el.textContent ?? ""),
      html: isInput ? "" : String(editableHit.el.innerHTML ?? ""),
      start: isInput ? (editableHit.el.selectionStart ?? 0) : 0,
      end: isInput ? (editableHit.el.selectionEnd ?? 0) : 0,
      direction: isInput ? editableHit.el.selectionDirection || "none" : "none",
      contenteditable: isInput ? "true" : editableHit.contenteditable,
      connected: editableHit.el.isConnected !== false,
      disabled: !!editableHit.el.disabled,
      read_only: !!editableHit.el.readOnly,
      aria_disabled: editableHit.el.getAttribute?.("aria-disabled") === "true",
      aria_readonly: editableHit.el.getAttribute?.("aria-readonly") === "true",
      focused: doc?.activeElement === editableHit.el,
      history_query_available: undo.available || redo.available,
      history_undo_enabled: undo.enabled,
      history_redo_enabled: redo.enabled,
      ...(controller ? { controller } : {}),
    };
  }
  const bounds = surface?.getBoundingClientRect?.() ?? { left: 0, top: 0 };
  return {
    x: (event.clientX ?? 0) - bounds.left,
    y: (event.clientY ?? 0) - bounds.top,
    default_prevented: !!event.defaultPrevented,
    target_present: true,
    foreign_surface: false,
    chrome_control: chromeControl,
    user_select: String(computed.userSelect ?? ""),
    webkit_user_select: String(computed.webkitUserSelect ?? ""),
    text_block_is_root: textBlockIsRoot,
    text_block_text: textBlockIsRoot ? "" : String(textBlock?.textContent ?? ""),
    thread_pane_id: threadPaneId,
    menu_generation: generation,
    page_selection_handle: pageSelectionHandle,
    select_all_root_handle: selectAllRootHandle,
    ...(editable ? { editable } : {}),
    ...(link ? { link } : {}),
    selection: {
      present: !!sel,
      range_count: !!(sel && sel.rangeCount > 0),
      collapsed: sel ? !!sel.isCollapsed : true,
      text: selectionText,
      has_anchor: !!sel?.anchorNode,
      has_focus: !!sel?.focusNode,
      anchor_inside_editable: anchorInsideEditable,
      end_inside_editable: endInsideEditable,
      anchor_inside_thread: anchorInsideThread,
      focus_inside_thread: focusInsideThread,
      range_start:
        editableHit?.kind === "contenteditable" &&
        range &&
        anchorInsideEditable &&
        endInsideEditable
          ? utf16OffsetWithin(editableHit.el, range.startContainer, range.startOffset)
          : 0,
      range_end:
        editableHit?.kind === "contenteditable" &&
        range &&
        anchorInsideEditable &&
        endInsideEditable
          ? utf16OffsetWithin(editableHit.el, range.endContainer, range.endOffset)
          : 0,
    },
    platform: doc?.documentElement?.dataset?.mobilePlatform || "unknown",
  };
}

function setNativeInputValue(el, nextValue) {
  const proto =
    String(el.tagName ?? "").toLowerCase() === "textarea"
      ? globalThis.HTMLTextAreaElement?.prototype
      : globalThis.HTMLInputElement?.prototype;
  const setter = proto && Object.getOwnPropertyDescriptor(proto, "value")?.set;
  if (setter) setter.call(el, nextValue);
  else el.value = nextValue;
}

function dispatchInputEvent(el, inputType) {
  const EventCtor = globalThis.InputEvent ?? globalThis.Event;
  if (!EventCtor) return;
  const ev =
    EventCtor === globalThis.InputEvent
      ? new EventCtor("input", { bubbles: true, inputType })
      : Object.assign(new EventCtor("input", { bubbles: true }), { inputType });
  el.dispatchEvent?.(ev);
}

function createPasteEvent(text) {
  const data = {
    getData(type) {
      return type === "text/plain" || type === "text" ? text : "";
    },
    types: ["text/plain"],
  };
  if (typeof globalThis.ClipboardEvent === "function") {
    try {
      const dt =
        typeof globalThis.DataTransfer === "function" ? new globalThis.DataTransfer() : null;
      if (dt) {
        dt.setData("text/plain", text);
        return new globalThis.ClipboardEvent("paste", {
          bubbles: true,
          cancelable: true,
          clipboardData: dt,
        });
      }
    } catch {
      // Fall through to synthetic cancelable Event below.
    }
  }
  const fallback = new globalThis.Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(fallback, "clipboardData", { value: data, configurable: true });
  return fallback;
}

export function executeEditEffects(effects, port, state, options = {}) {
  const doc = options.document ?? globalThis.document;
  const win = options.window ?? globalThis.window;
  const clipboard = options.clipboard ?? globalThis.navigator?.clipboard;
  const controllers = options.controllers;
  const pendingAsync = [];
  for (const effect of effects ?? []) {
    switch (effect.type) {
      case "Command": {
        let ok = false;
        try {
          ok =
            typeof doc?.execCommand === "function"
              ? !!doc.execCommand(
                  effect.command,
                  false,
                  effect.has_value ? effect.value : undefined,
                )
              : false;
        } catch {
          ok = false;
        }
        const live = currentLiveEditable(state);
        port.complete(1, effect.ticket, ok, live ? { live } : "");
        break;
      }
      case "WriteClipboard": {
        if (clipboard?.writeText) {
          pendingAsync.push(
            Promise.resolve()
              .then(() => clipboard.writeText(effect.text))
              .catch(() => {}),
          );
        }
        break;
      }
      case "ReadClipboard": {
        const read = clipboard?.readText
          ? Promise.resolve().then(() => clipboard.readText())
          : Promise.resolve("");
        pendingAsync.push(
          read
            .then((text) => {
              if (state.closed) return;
              const live = currentLiveEditable(state);
              port.complete(2, effect.ticket, true, {
                text: typeof text === "string" ? text : "",
                ...(live ? { live } : {}),
              });
            })
            .catch(() => {
              if (state.closed) return;
              const live = currentLiveEditable(state);
              port.complete(2, effect.ticket, false, live ? { live } : "");
            }),
        );
        break;
      }
      case "FocusEditable": {
        const el = state.elements.get(effect.key);
        el?.focus?.({ preventScroll: true });
        break;
      }
      case "RestoreInputSelection": {
        const el = state.elements.get(effect.key);
        trySetSelectionRange(el, effect.start, effect.end, effect.direction || "none");
        break;
      }
      case "RestoreRichSelection": {
        const el = state.elements.get(effect.key);
        if (el) setRichRangeByUtf16(el, effect.start, effect.end);
        break;
      }
      case "CollapseRichSelection": {
        const el = state.elements.get(effect.key);
        if (el) setRichRangeByUtf16(el, effect.offset, effect.offset);
        break;
      }
      case "RestorePageSelection": {
        if (effect.generation !== state.generation) break;
        const entry = state.handles.get(effect.handle);
        const sel = doc?.getSelection?.();
        if (entry?.range && sel) {
          sel.removeAllRanges?.();
          sel.addRange?.(entry.range);
        }
        break;
      }
      case "ReplaceInputRange": {
        const el = state.elements.get(effect.key);
        if (!el) break;
        setNativeInputValue(el, effect.value);
        dispatchInputEvent(el, "insertText");
        trySetSelectionRange(el, effect.caret, effect.caret, "none");
        break;
      }
      case "SelectAllInput": {
        const el = state.elements.get(effect.key);
        if (!el) break;
        if (typeof el.select === "function") el.select();
        else trySetSelectionRange(el, effect.start, effect.end, "none");
        break;
      }
      case "SelectRichContents": {
        const el = state.elements.get(effect.key);
        const sel = doc?.getSelection?.();
        if (el && sel && typeof doc?.createRange === "function") {
          const range = doc.createRange();
          range.selectNodeContents(el);
          sel.removeAllRanges?.();
          sel.addRange?.(range);
        }
        break;
      }
      case "SelectPageContents": {
        if (effect.generation !== state.generation) break;
        const entry = state.handles.get(effect.handle);
        const sel = doc?.getSelection?.();
        if (entry?.node && sel && typeof doc?.createRange === "function") {
          const range = doc.createRange();
          range.selectNodeContents(entry.node);
          sel.removeAllRanges?.();
          sel.addRange?.(range);
        }
        break;
      }
      case "DeleteRichRange":
      case "InsertRichText": {
        const el = state.elements.get(effect.key);
        if (!el) break;
        el.textContent = effect.value;
        dispatchInputEvent(el, effect.input_type || "insertFromPaste");
        break;
      }
      case "ClearRichContent": {
        const el = state.elements.get(effect.key);
        if (!el) break;
        el.textContent = "";
        dispatchInputEvent(el, effect.input_type || "deleteContentBackward");
        break;
      }
      case "DispatchPasteEvent": {
        const el = state.elements.get(effect.key);
        if (!el) break;
        const ev = createPasteEvent(effect.text);
        const notCanceled = el.dispatchEvent ? el.dispatchEvent(ev) : true;
        const liveAfter = snapshotLiveEditable(el, effect.key, "contenteditable") ?? {
          key: effect.key,
          kind: "contenteditable",
          connected: false,
        };
        port.complete(3, effect.ticket, !notCanceled, liveAfter);
        break;
      }
      case "ControllerUndo":
        controllers?.get?.(state.elements.get(effect.key))?.undo?.();
        break;
      case "ControllerRedo":
        controllers?.get?.(state.elements.get(effect.key))?.redo?.();
        break;
      case "ControllerDeleteSelection":
        controllers
          ?.get?.(state.elements.get(effect.key))
          ?.deleteSelection?.(effect.start, effect.end);
        break;
      case "ControllerPastePlainText":
        controllers?.get?.(state.elements.get(effect.key))?.pastePlainText?.(effect.text);
        break;
      case "ControllerClear":
        controllers?.get?.(state.elements.get(effect.key))?.clear?.();
        break;
      case "ControllerToggleVoice":
        controllers?.get?.(state.elements.get(effect.key))?.toggleVoice?.();
        break;
      case "OpenInSystemBrowser": {
        const safeUrl = resolveAllowedSystemUrl(effect.url);
        const ok =
          safeUrl !== null &&
          typeof win?.open === "function" &&
          win.open(safeUrl, "_blank", "noopener,noreferrer") !== null;
        port.complete(4, effect.ticket, ok, ok ? "" : "Error");
        break;
      }
      case "ShowEmojiPanel":
      case "OpenInAppBrowser": {
        port.complete(4, effect.ticket, false, "Error");
        break;
      }
      default:
        break;
    }
  }
  return pendingAsync;
}

export function drainEditEffects(port, state, redraw, options = {}) {
  let ran = false;
  for (let pass = 0; pass < MAX_DRAIN_PASSES; pass++) {
    const batch = port.effects();
    if (!batch.length) break;
    ran = true;
    const pending = executeEditEffects(batch, port, state, options);
    if (pending.length) {
      void Promise.all(pending).then(() => {
        if (!state.closed) {
          drainEditEffects(port, state, redraw, options);
          redraw?.();
        }
      });
    }
  }
  return ran;
}

export function installEditContextMenu(surface, port, redraw, options = {}) {
  const state = createEditMenuState();
  state.closed = false;
  const abort = new AbortController();
  const onContextMenu = (event) => {
    // Bubble phase runs after `compact.js` capture-phase `installHolds`.
    if (event.defaultPrevented || state.closed) return;
    const staging = createEditMenuState();
    staging.generation = state.generation;
    staging.nextKey = state.nextKey;
    const snapshot = captureEditContext(event, surface, staging, options);
    if (!snapshot) return;
    if (port.open(snapshot)) {
      state.generation = staging.generation;
      state.nextKey = staging.nextKey;
      state.activeEditable = staging.activeEditable;
      state.elements = staging.elements;
      state.handles = staging.handles;
      event.preventDefault();
      drainEditEffects(port, state, redraw, options);
      redraw?.();
    }
  };
  surface.addEventListener("contextmenu", onContextMenu, {
    capture: false,
    signal: abort.signal,
  });
  return {
    drain() {
      if (state.closed) return false;
      return drainEditEffects(port, state, redraw, options);
    },
    close() {
      state.closed = true;
      clearMenuState(state);
      abort.abort();
    },
  };
}
