import { useEffect, useRef, type RefObject } from "react";
import {
  captureEditorSnapshot,
  restoreEditorSnapshot,
  snapshotsEqual,
  type EditorSnapshot,
} from "./editorSnapshot";
import { createUndoHistory, type UndoHistory } from "./undoHistory";

/**
 * Native input types that merge into one undo step. Runs of typing or
 * deleting merge while the user keeps going. Dragging text inside the editor
 * fires deleteByDrag then insertFromDrop, which merge so one undo puts the
 * text back where it was.
 */
function groupForInputType(inputType: string): string | undefined {
  if (inputType === "insertText") return "insert";
  if (inputType === "deleteByDrag" || inputType === "insertFromDrop") return "drag";
  if (inputType.startsWith("delete") && inputType !== "deleteByCut") return "delete";
  return undefined;
}

/**
 * A change to state outside the editor that belongs to one undo step, such as
 * the attachments a restored draft brings. Undo calls `undo` when it steps
 * back over the step, and redo calls `redo` when it steps onto it again.
 */
export interface ExternalUndoChange {
  undo(): void;
  redo(): void;
  /** Release resources only when no retained history step can restore them. */
  dispose?(): void;
}

/** One step of the composer's history. */
interface UndoStep extends EditorSnapshot {
  external?: ExternalUndoChange;
}

/**
 * Undo history for the composer's contentEditable. The composer edits the DOM
 * directly for chips, pastes and voice input, and Chromium's native undo stack
 * only records edits Chromium made itself, so the composer keeps its own
 * history and handles every undo and redo.
 *
 * Call `beforeInput` before a native edit so the history sees the latest
 * caret, and `commitInput` after it. `edit` wraps a programmatic change.
 * `beginEdit` and `finishEdit` wrap a change made over several calls, like a
 * live voice transcript.
 */
export function useComposerUndoHistory(
  editorRef: RefObject<HTMLDivElement | null>,
  onRestored: () => void,
) {
  const historyRef = useRef<UndoHistory<UndoStep> | null>(null);
  // The editor as it was before a `beginEdit` edit that `finishEdit` has not
  // recorded yet. The DOM has changed since then, but the history has not.
  const pendingBeforeRef = useRef<EditorSnapshot | null>(null);
  // Set by deleteByDrag, which only fires when the dragged text came from
  // this editor. The insertFromDrop after it is the other half of that move.
  const dragMoveRef = useRef(false);

  function history(editor: HTMLDivElement): UndoHistory<UndoStep> {
    historyRef.current ??= createUndoHistory<UndoStep>({
      initial: captureEditorSnapshot(editor),
      onDiscard: (step, retained) => {
        const external = step.external;
        if (external && !retained.some((candidate) => candidate.external === external))
          external.dispose?.();
      },
    });
    return historyRef.current;
  }

  /** Swap the current step's snapshot and keep its external change. */
  function replaceCurrent(undoHistory: UndoHistory<UndoStep>, snapshot: EditorSnapshot) {
    const external = undoHistory.current().external;
    undoHistory.replaceCurrent(external ? { ...snapshot, external } : snapshot);
  }

  /**
   * Record what an unfinished `beginEdit` edit has changed so far as its own
   * step. Another edit is about to land first, and it must not overwrite the
   * state the pending edit started from. Returns false if nothing was pending.
   */
  function flushPendingEdit(undoHistory: UndoHistory<UndoStep>, snapshot: EditorSnapshot) {
    const before = pendingBeforeRef.current;
    if (!before) return false;
    pendingBeforeRef.current = null;
    replaceCurrent(undoHistory, before);
    if (snapshot.html === before.html) replaceCurrent(undoHistory, snapshot);
    else undoHistory.record(snapshot);
    return true;
  }

  /**
   * Bring the current step up to date with the editor before an edit. A moved
   * caret ends the current typing run. `startStep` ends it even if nothing moved.
   */
  function sync(startStep = false) {
    const editor = editorRef.current;
    if (!editor) return;
    const snapshot = captureEditorSnapshot(editor);
    const undoHistory = history(editor);
    if (flushPendingEdit(undoHistory, snapshot)) return;
    if (startStep || !snapshotsEqual(snapshot, undoHistory.current())) {
      replaceCurrent(undoHistory, snapshot);
    }
  }

  function commit(group?: string, external?: ExternalUndoChange) {
    const editor = editorRef.current;
    if (!editor) {
      external?.dispose?.();
      return;
    }
    const snapshot = captureEditorSnapshot(editor);
    const undoHistory = history(editor);
    if (external) {
      // The external state changed even if the text did not, so this is
      // always a step of its own.
      undoHistory.record({ ...snapshot, external });
    } else if (snapshot.html === undoHistory.current().html) {
      replaceCurrent(undoHistory, snapshot);
    } else {
      undoHistory.record(snapshot, group);
    }
  }

  function apply(action: "undo" | "redo") {
    const editor = editorRef.current;
    if (!editor) return;
    const undoHistory = history(editor);
    // Fold in content the history missed, but keep the caret each step saved:
    // redo puts the caret where the edit left it, not where the user moved it.
    const snapshot = captureEditorSnapshot(editor);
    if (!flushPendingEdit(undoHistory, snapshot) && snapshot.html !== undoHistory.current().html) {
      replaceCurrent(undoHistory, snapshot);
    }
    const left = undoHistory.current();
    const target = action === "undo" ? undoHistory.undo() : undoHistory.redo();
    if (!target) return;
    restoreEditorSnapshot(editor, target);
    if (action === "undo") left.external?.undo();
    else target.external?.redo();
    onRestored();
  }

  function canUndo(): boolean {
    const pendingBefore = pendingBeforeRef.current;
    const editor = editorRef.current;
    if (pendingBefore && editor && captureEditorSnapshot(editor).html !== pendingBefore.html) {
      return true;
    }
    return historyRef.current?.canUndo() ?? false;
  }

  function canRedo(): boolean {
    const pendingBefore = pendingBeforeRef.current;
    const editor = editorRef.current;
    if (pendingBefore && editor && captureEditorSnapshot(editor).html !== pendingBefore.html) {
      return false;
    }
    return historyRef.current?.canRedo() ?? false;
  }

  /**
   * Record a programmatic edit as its own undo step. Pass `external` when the
   * edit also changed state outside the editor, so undo and redo revert and
   * reapply that state along with the text.
   */
  function edit(run: () => void, external?: ExternalUndoChange) {
    sync();
    run();
    commit(undefined, external);
  }

  useEffect(
    () => () => {
      const current = historyRef.current;
      if (!current) return;
      const { external: _external, ...snapshot } = current.current();
      current.reset(snapshot);
    },
    [],
  );

  return {
    edit,
    /**
     * Start an edit made over several calls. Call it before the edit's first
     * DOM change. The editor as it is now becomes the before-state of the
     * step `finishEdit` records.
     */
    beginEdit() {
      const editor = editorRef.current;
      if (!editor) return;
      history(editor);
      pendingBeforeRef.current ??= captureEditorSnapshot(editor);
    },
    /** Make the last change of a `beginEdit` edit and record the whole edit as one step. */
    finishEdit(run: () => void) {
      const editor = editorRef.current;
      const before = pendingBeforeRef.current;
      if (!editor || !before) {
        edit(run);
        return;
      }
      pendingBeforeRef.current = null;
      replaceCurrent(history(editor), before);
      run();
      commit();
    },
    /** Call from the native beforeinput event, before Chromium changes the DOM. */
    beforeInput(inputType: string) {
      const dragMove = dragMoveRef.current;
      dragMoveRef.current = inputType === "deleteByDrag";
      // The drop half of a move inside the editor merges into the step its
      // deleteByDrag started, so the caret jump to the drop point must not
      // end that step. A drop from outside the editor is a step of its own.
      if (inputType === "insertFromDrop" && dragMove) return;
      sync(inputType === "deleteByDrag" || inputType === "insertFromDrop");
    },
    /** Record a native edit, merging runs of typing or deleting into one step. */
    commitInput(inputType: string) {
      if (inputType === "historyUndo" || inputType === "historyRedo") {
        // Chromium ran its own undo without a cancelable beforeinput, as
        // document.execCommand("undo") does. Put back the step the history
        // knows and take ours instead.
        const editor = editorRef.current;
        if (!editor) return;
        pendingBeforeRef.current = null;
        restoreEditorSnapshot(editor, history(editor).current());
        apply(inputType === "historyUndo" ? "undo" : "redo");
        return;
      }
      commit(groupForInputType(inputType));
    },
    /** Call when an IME composition starts. */
    compositionStart() {
      sync();
    },
    /** Record a finished IME composition as one step. */
    compositionEnd() {
      commit();
    },
    /** Forget every step, as after submit or when a saved draft loads. */
    reset() {
      const editor = editorRef.current;
      if (!editor) return;
      pendingBeforeRef.current = null;
      dragMoveRef.current = false;
      history(editor).reset(captureEditorSnapshot(editor));
    },
    /** Whether `apply("undo")` has a previous step to restore. */
    canUndo,
    /** Whether `apply("redo")` has a next step to restore. */
    canRedo,
    /** Step back or forward one edit and restore the editor to match. */
    apply,
  };
}

/** Which history action a key press asks for, if any. */
export function historyActionForKey(event: {
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
}): "undo" | "redo" | null {
  if (!(event.ctrlKey || event.metaKey) || event.altKey) return null;
  const key = event.key.toLowerCase();
  if (key === "z") return event.shiftKey ? "redo" : "undo";
  if (key === "y" && event.ctrlKey && !event.shiftKey) return "redo";
  return null;
}
