/**
 * Optional editing hook registered by rich contentEditable fields (such as the
 * chat composer) so the shared right-click edit menu can drive the editor's own
 * undo history, plain-text paste, selection deletion, clear, and voice input.
 */
export interface EditableVoiceInput {
  canToggle: () => boolean;
  isActive: () => boolean;
  toggle: () => boolean;
}

export interface EditableEditController {
  canUndo: () => boolean;
  canRedo: () => boolean;
  undo: () => void;
  redo: () => void;
  hasContent: () => boolean;
  pastePlainText: (text: string) => void;
  deleteSelection: (range: Range) => void;
  clear: () => void;
  voiceInput?: EditableVoiceInput;
}

const controllers = new WeakMap<HTMLElement, EditableEditController>();

/** Attach an edit controller to a host element and return a cleanup disposer. */
export function registerEditableController(
  element: HTMLElement,
  controller: EditableEditController,
): () => void {
  controllers.set(element, controller);
  return () => {
    if (controllers.get(element) === controller) {
      controllers.delete(element);
    }
  };
}

export function getEditableController(element: HTMLElement): EditableEditController | null {
  return controllers.get(element) ?? null;
}
