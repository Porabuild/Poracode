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
 * The text a class name must appear in for the bundle to be able to apply it.
 * Hand-written and HeroUI names are matched by their BEM block, which survives
 * template-literal composition such as `block__${element}`. Tailwind names that
 * carry arbitrary values or variants (`[`, `:`, `/`, `(`) are matched whole,
 * because they are always written out in full.
 */
function classProbe(name: string): string {
  return /[[:/(]/u.test(name) ? name : name.replace(/(?:__|--).*$/u, "");
}

/** True when some class of the selector cannot match: the bundle never mentions it. */
function needsAbsentClass(
  selector: readonly SelectorComponent[],
  isMentioned: (probe: string) => boolean,
): boolean {
  return selector.some(
    (component) =>
      component.type === "class" &&
      typeof component.name === "string" &&
      !isMentioned(classProbe(component.name)),
  );
}

/**
 * Removes style rules that the extension can never apply:
 * - every selector requires `[data-compact-layout]`, which the side panel never
 *   sets (`supportsCompactLayout()` in `src/renderer/adaptiveLayout.ts`);
 * - every selector requires a class that no bundled script or the page HTML
 *   mentions, such as KaTeX, xterm and the surfaces the extension omits.
 * Rules that mix a dead selector with a live one stay whole, and classes inside
 * `:not()` or `:is()` are never inspected.
 */
export function pruneExtensionCss(css: string, bundleText: string): string {
  const mentioned = new Map<string, boolean>();
  const isMentioned = (probe: string): boolean => {
    let found = mentioned.get(probe);
    if (found === undefined) {
      found = bundleText.includes(probe);
      mentioned.set(probe, found);
    }
    return found;
  };
  const { code } = transform({
    filename: "extension.css",
    code: Buffer.from(css),
    minify: true,
    targets: EXTENSION_CSS_TARGETS,
    visitor: {
      Rule: {
        style(rule) {
          const selectors = rule.value.selectors as unknown as SelectorComponent[][];
          const dead = selectors.every(
            (selector) =>
              requiresCompactLayout(selector) || needsAbsentClass(selector, isMentioned),
          );
          return dead ? [] : undefined;
        },
      },
    },
  });
  return code.toString();
}

function sourceText(source: string | Uint8Array): string {
  return typeof source === "string" ? source : Buffer.from(source).toString("utf8");
}

/**
 * Prunes the extension's stylesheets once the bundle is complete. It runs after
 * Vite's HTML and CSS plugins so every script chunk and `index.html` exist.
 */
export function extensionCssPrune(): Plugin {
  return {
    name: "poracode-extension-css-prune",
    apply: "build",
    enforce: "post",
    generateBundle(_options, bundle) {
      let bundleText = "";
      for (const output of Object.values(bundle)) {
        if (output.type === "chunk") bundleText += output.code;
        else if (output.fileName.endsWith(".html")) bundleText += sourceText(output.source);
      }
      for (const output of Object.values(bundle)) {
        if (output.type !== "asset" || !output.fileName.endsWith(".css")) continue;
        output.source = pruneExtensionCss(sourceText(output.source), bundleText);
      }
    },
  };
}
