import { resolve } from "node:path";
import type { Plugin } from "vite";

// Roots the extension's chat sidebar never renders.
const OMITTED_SURFACES = new Set([
  "@/renderer/views/MainView/MainView",
  "@/renderer/windowApps/SideChatWindowApp",
  "@/renderer/windowApps/ThreadWindowApp",
  "@/renderer/windowApps/BrowserExtractWindowApp",
  "@/renderer/pwa/BrowserRuntimeServices",
  // MainView-only panels behind deferredFeatures: Rolldown still emits a
  // dynamic import's chunk after tree-shaking drops the import, and those dead
  // chunks would keep the device workspace and git review panel alive.
  "@/renderer/views/MainView/parts/ProjectAuxiliaryPanel",
  "@/renderer/views/MainView/parts/MobileWorkspacePage",
  "@/renderer/views/PullRequestsOverlay/PullRequestsOverlay",
  "@/renderer/views/AutomationsView/AutomationsView",
  // The sidebar lists only GUI chats, so it never shows a terminal thread.
  "@/renderer/components/terminal/XTermSurface",
]);

const STUB = resolve(import.meta.dirname, "../renderer/sidebar/extensionOmittedSurfaces.tsx");

/**
 * Resolves the surfaces above to one stub in the Chrome extension build, which
 * drops their module graphs (editor, settings, terminal, window apps) from the
 * package; see src/renderer/sidebar/extensionOmittedSurfaces.tsx. A plugin,
 * not `resolve.alias`, keeps the config's alias list statically readable by
 * the local test-impact scanner.
 */
export function extensionOmittedSurfaces(): Plugin {
  return {
    name: "poracode-extension-omitted-surfaces",
    enforce: "pre",
    resolveId(source) {
      return OMITTED_SURFACES.has(source) ? STUB : null;
    },
  };
}
