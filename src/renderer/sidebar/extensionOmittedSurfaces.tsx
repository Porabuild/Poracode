/**
 * Stand-ins for the desktop and PWA roots, and the MainView-only panels they
 * lazy-load, that the Chrome extension build never renders. The
 * `src/build/extensionOmittedSurfaces.ts` Vite plugin points those modules here
 * when `PORACODE_BUILD_TARGET=extension`, so their whole module graph (editor,
 * settings, terminal, window apps, device workspace, git review, xterm) stays
 * out of the extension package.
 *
 * The extension always takes the chat-sidebar branch in `app.tsx`
 * (`isChatSidebarSurface()` is a build-time constant there), so none of these
 * render. Each keeps the export name of the module it replaces.
 */
function OmittedSurface(): null {
  return null;
}

export const MainView = OmittedSurface;
export const SideChatWindowApp = OmittedSurface;
export const ThreadWindowApp = OmittedSurface;
export const BrowserExtractWindowApp = OmittedSurface;
export const BrowserRuntimeServices = OmittedSurface;
export const ProjectAuxiliaryPanel = OmittedSurface;
export const MobileWorkspacePage = OmittedSurface;
export const PullRequestsOverlay = OmittedSurface;
export const AutomationsView = OmittedSurface;
export const XTermSurface = OmittedSurface;
