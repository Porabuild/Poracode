import type { Plugin } from "vite";

const LOWLIGHT_ENTRY_RE = /[\\/]lowlight[\\/]index\.js$/u;

/**
 * The Chrome extension highlights diffs with highlight.js's common grammars
 * (about 37 languages) instead of all ~190, which `@git-diff-view` registers
 * through lowlight's `all` export: that set made the diff worker about 0.9 MB.
 * Other languages render without highlighting. Register it for the page and
 * the worker bundles, since workers do not inherit the page's plugins.
 */
export function extensionCommonDiffGrammars(): Plugin {
  return {
    name: "poracode-extension-common-diff-grammars",
    enforce: "pre",
    resolveId(source, importer) {
      if (source !== "./lib/all.js" || !importer || !LOWLIGHT_ENTRY_RE.test(importer)) return null;
      return this.resolve("./lib/common.js", importer, { skipSelf: true });
    },
  };
}
