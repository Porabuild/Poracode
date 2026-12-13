/**
 * Thin re-export for Electron main IPC handlers (`detectProjectIcon`,
 * `listProjectIconFiles`). The canonical implementation lives in
 * `src/host/projectIcons/discoverProjectIcon.ts` so desktop and standalone
 * hosts share one tiered discovery engine.
 */
export {
  detectProjectIconFile,
  listProjectIconFiles,
} from "@/host/projectIcons/discoverProjectIcon";
