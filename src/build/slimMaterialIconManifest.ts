import { readFileSync } from "node:fs";
import type { Plugin } from "vite";

const MANIFEST_RE = /[\\/]material-icon-theme[\\/]dist[\\/]material-icons\.json(?:\?|$)/u;

/**
 * The tables the common and composer `fileIcons.ts` resolvers read. The theme
 * also ships expanded-folder, light and high-contrast tables (about 160 KiB of
 * the 440 KiB manifest) that neither resolver uses, yet every client parsed
 * them on startup because the composer resolves file icons.
 */
export const MATERIAL_ICON_MANIFEST_KEYS = [
  "iconDefinitions",
  "fileExtensions",
  "fileNames",
  "folderNames",
  "languageIds",
  "file",
  "folder",
] as const;

/** Serves the icon theme manifest with only the tables the resolver reads. */
export function slimMaterialIconManifest(): Plugin {
  return {
    name: "poracode-slim-material-icon-manifest",
    enforce: "pre",
    load: {
      filter: { id: MANIFEST_RE },
      handler(id) {
        if (!MANIFEST_RE.test(id)) return null;
        const path = id.split("?", 1)[0]!;
        const manifest = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
        return JSON.stringify(
          Object.fromEntries(MATERIAL_ICON_MANIFEST_KEYS.map((key) => [key, manifest[key]])),
        );
      },
    },
  };
}
