import { transform } from "lightningcss";
import type { Plugin } from "vite";

const COMPACT_LAYOUT_ATTRIBUTE = "data-compact-layout";
/** `minimum_chrome_version` in `chrome-extension/manifest.json`, in Lightning CSS form. */
const EXTENSION_CSS_TARGETS = { chrome: 116 << 16 };

type SelectorComponent = { type: string; name?: unknown };

/** True when the selector only matches while the compact-layout attribute is set. */
function requiresCompactLayout(selector: readonly SelectorComponent[]): boolean {
  return selector.some(
    (component) => component.type === "attribute" && component.name === COMPACT_LAYOUT_ATTRIBUTE,
  );
}

/**
 * Removes style rules whose every selector requires `[data-compact-layout]`.
 * Rules that mix a compact selector with a live one stay whole, and
 * `:not([data-compact-layout])` is nested, so it never counts as requiring it.
 */
export function dropCompactLayoutRules(css: string): string {
  const { code } = transform({
    filename: "extension.css",
    code: Buffer.from(css),
    minify: true,
    targets: EXTENSION_CSS_TARGETS,
    visitor: {
      Rule: {
        style(rule) {
          const selectors = rule.value.selectors as unknown as SelectorComponent[][];
          return selectors.every(requiresCompactLayout) ? [] : undefined;
        },
      },
    },
  });
  return code.toString();
}

/**
 * The Chrome extension never enters the compact (phone) layout:
 * `supportsCompactLayout()` in `src/renderer/adaptiveLayout.ts` is false on the
 * chat sidebar surface, so `[data-compact-layout]` is never set there. Its
 * rules are about 50 KiB of the shared stylesheet the side panel parses on
 * every open.
 */
export function extensionCompactLayoutCss(): Plugin {
  return {
    name: "poracode-extension-compact-layout-css",
    apply: "build",
    enforce: "post",
    generateBundle(_options, bundle) {
      for (const output of Object.values(bundle)) {
        if (output.type !== "asset" || !output.fileName.endsWith(".css")) continue;
        output.source = dropCompactLayoutRules(
          typeof output.source === "string"
            ? output.source
            : Buffer.from(output.source).toString("utf8"),
        );
      }
    },
  };
}
