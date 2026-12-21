import { useShallow } from "zustand/shallow";
import { createArrayKeyedMap } from "./derivations";
import { buildTabParentLabels } from "./editorTabLabels";
import { useFileEditorStore } from "./fileEditorStore";
import type { ProjectFileReadStatus } from "@/shared/contracts";

const getTabParentLabel = createArrayKeyedMap((tabs: string[]) => buildTabParentLabels(tabs));

/** Ordered list of open tab paths (shallow-stable). */
export function useTabPaths(): string[] {
  return useFileEditorStore(useShallow((s) => s.tabs));
}

/** Currently active (selected) tab path, or null when none is selected. */
export function useActiveTabPath(): string | null {
  return useFileEditorStore((s) => s.activePath);
}

/** Shortest disambiguating parent directory label when another tab shares this basename. */
export function useTabParentLabel(path: string): string | undefined {
  return useFileEditorStore((s) => getTabParentLabel(s.tabs, path));
}

/** Whether a specific path is the currently active (selected) tab. */
export function useIsTabActive(path: string): boolean {
  return useFileEditorStore((s) => s.activePath === path);
}

/** Whether a specific tab is the preview tab. */
export function useIsTabPreview(path: string): boolean {
  return useFileEditorStore((s) => s.previewTab === path);
}

/** Whether a specific tab's buffer has unsaved changes. */
export function useIsTabDirty(path: string): boolean {
  return useFileEditorStore((s) => {
    const buf = s.buffers[path];
    return buf?.status === "ready" && buf.isDirty;
  });
}

/** Active buffer content, or undefined if none open / not ready. */
export function useActiveBufferContent(): string | undefined {
  return useFileEditorStore((s) => {
    const path = s.activePath;
    if (!path) return undefined;
    const buf = s.buffers[path];
    return buf?.status === "ready" ? buf.content : undefined;
  });
}

/** Status of the active buffer. */
export function useActiveBufferStatus(): ProjectFileReadStatus | "loading" | null {
  return useFileEditorStore((s) => {
    const path = s.activePath;
    if (!path) return null;
    const buffer = s.buffers[path];
    return buffer?.isLoading ? "loading" : (buffer?.status ?? null);
  });
}

/** Dirty flag for the currently active buffer. */
export function useIsActiveBufferDirty(): boolean {
  return useFileEditorStore((s) => {
    const path = s.activePath;
    if (!path) return false;
    const buf = s.buffers[path];
    return buf?.status === "ready" && buf.isDirty;
  });
}

/** Whether a given path is currently open as a tab (not necessarily active). */
export function useIsPathOpenInTab(path: string): boolean {
  return useFileEditorStore((s) => s.tabs.includes(path));
}

/** Imperative check: any open buffer has unsaved changes. */
export function hasDirtyEditorBuffers(): boolean {
  return Object.values(useFileEditorStore.getState().buffers).some(
    (buffer) => buffer.status === "ready" && buffer.isDirty,
  );
}
