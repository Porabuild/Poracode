// @vitest-environment node
import { readdirSync, readFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import { parse } from "@babel/parser";
import { describe, expect, it } from "vitest";

const rendererRoot = resolve(import.meta.dirname, "../..");

function productionTsxFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const full = resolve(directory, entry.name);
    if (entry.isDirectory()) return productionTsxFiles(full);
    return entry.name.endsWith(".tsx") &&
      !/\.(?:test|spec|fixtures?|testFixtures)\./.test(entry.name) &&
      !entry.name.startsWith("__")
      ? [full]
      : [];
  });
}

function walkAst(value: unknown, visit: (node: Record<string, unknown>) => void) {
  if (!value || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (const child of value) walkAst(child, visit);
    return;
  }
  const node = value as Record<string, unknown>;
  if (typeof node.type !== "string") return;
  visit(node);
  for (const [key, child] of Object.entries(node)) {
    if (
      key === "loc" ||
      key === "start" ||
      key === "end" ||
      key === "tokens" ||
      key === "comments"
    ) {
      continue;
    }
    walkAst(child, visit);
  }
}

function jsxName(node: Record<string, unknown> | undefined): string {
  if (!node) return "";
  if (node.type === "JSXIdentifier" && typeof node.name === "string") return node.name;
  if (node.type === "JSXMemberExpression") {
    return `${jsxName(node.object as Record<string, unknown>)}.${jsxName(node.property as Record<string, unknown>)}`;
  }
  return "";
}

function classNameText(opening: Record<string, unknown>, source: string): string {
  const attributes = opening.attributes;
  if (!Array.isArray(attributes)) return "";
  for (const attr of attributes) {
    if (
      attr &&
      typeof attr === "object" &&
      attr.type === "JSXAttribute" &&
      attr.name?.name === "className"
    ) {
      if (attr.value?.type === "StringLiteral") return attr.value.value as string;
      if (attr.value?.type === "JSXExpressionContainer" && attr.value.expression) {
        const expr = attr.value.expression as { start?: number; end?: number };
        if (typeof expr.start === "number" && typeof expr.end === "number") {
          return source.slice(expr.start, expr.end).replace(/\s+/g, " ");
        }
      }
    }
  }
  return "";
}

/** Dark-scrim full-screen overlays where light-on-dark camera UI is intentional. */
const DARK_SCRIM_BUTTON_ALLOWLIST = new Set(["components/common/QrScanner.tsx"]);

describe("renderer UI primitive drift contract", () => {
  const files = productionTsxFiles(rendererRoot);

  it("routes Input and TextArea through the shared common wrappers", () => {
    const violations: string[] = [];
    const forbiddenSources = new Set([
      "@heroui/react",
      "@heroui/react/input",
      "@heroui/react/textarea",
    ]);
    for (const file of files) {
      const rel = relative(rendererRoot, file).replace(/\\/g, "/");
      if (rel === "components/common/Input.tsx" || rel === "components/common/TextArea.tsx") {
        continue;
      }
      const source = readFileSync(file, "utf8");
      if (!source.includes("@heroui/react")) continue;
      const ast = parse(source, { sourceType: "module", plugins: ["typescript", "jsx"] });
      for (const stmt of ast.program.body) {
        if (
          stmt.type !== "ImportDeclaration" ||
          stmt.importKind === "type" ||
          !forbiddenSources.has(stmt.source.value)
        ) {
          continue;
        }
        for (const specifier of stmt.specifiers) {
          if (specifier.type !== "ImportSpecifier" || specifier.importKind === "type") continue;
          const imported =
            specifier.imported.type === "Identifier"
              ? specifier.imported.name
              : specifier.imported.value;
          if (imported === "Input" || imported === "TextArea") {
            violations.push(
              `${rel}:${stmt.loc?.start.line ?? 0}: import ${imported} from @/renderer/components/common/${imported}`,
            );
          }
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it("uses PixelLoader without animate-spin instead of Lucide Loader* or HeroUI Spinner", () => {
    const violations: string[] = [];
    const forbiddenLucide = new Set(["Loader", "Loader2", "LoaderCircle", "LoaderPinwheel"]);
    for (const file of files) {
      const rel = relative(rendererRoot, file).replace(/\\/g, "/");
      const source = readFileSync(file, "utf8");
      if (
        !source.includes("lucide-react") &&
        !source.includes("@heroui/react") &&
        !source.includes("PixelLoader")
      ) {
        continue;
      }
      const ast = parse(source, { sourceType: "module", plugins: ["typescript", "jsx"] });
      for (const stmt of ast.program.body) {
        if (stmt.type !== "ImportDeclaration" || stmt.importKind === "type") continue;
        const from = stmt.source.value;
        for (const specifier of stmt.specifiers) {
          if (specifier.type !== "ImportSpecifier" || specifier.importKind === "type") continue;
          const imported =
            specifier.imported.type === "Identifier"
              ? specifier.imported.name
              : specifier.imported.value;
          if (from === "lucide-react" && forbiddenLucide.has(imported)) {
            violations.push(
              `${rel}:${stmt.loc?.start.line ?? 0}: replace ${imported} with PixelLoader`,
            );
          }
          if (
            (from === "@heroui/react" || from === "@heroui/react/spinner") &&
            imported === "Spinner"
          ) {
            violations.push(
              `${rel}:${stmt.loc?.start.line ?? 0}: replace Spinner with PixelLoader`,
            );
          }
        }
      }
      if (source.includes("PixelLoader") && source.includes("animate-spin")) {
        walkAst(ast.program, (node) => {
          if (node.type !== "JSXOpeningElement") return;
          if (jsxName(node.name as Record<string, unknown>) !== "PixelLoader") return;
          const cls = classNameText(node, source);
          if (/\banimate-spin\b/.test(cls)) {
            const line = (node.loc as { start?: { line?: number } } | undefined)?.start?.line ?? 0;
            violations.push(`${rel}:${line}: do not apply animate-spin to PixelLoader`);
          }
        });
      }
    }
    expect(violations).toEqual([]);
  });

  it("prevents light-mode-breaking white text overrides on Button controls and welcome chrome", () => {
    const violations: string[] = [];
    const whiteTextPattern = /(?:^|[\s"'`{,(])(!?text-white(?:\/\d+)?|hover:text-white)\b/;
    for (const file of files) {
      const rel = relative(rendererRoot, file).replace(/\\/g, "/");
      if (DARK_SCRIM_BUTTON_ALLOWLIST.has(rel)) continue;
      const source = readFileSync(file, "utf8");
      if (!source.includes("text-white")) continue;
      const ast = parse(source, { sourceType: "module", plugins: ["typescript", "jsx"] });
      walkAst(ast.program, (node) => {
        if (node.type !== "JSXOpeningElement") return;
        if (jsxName(node.name as Record<string, unknown>) !== "Button") return;
        const cls = classNameText(node, source);
        if (whiteTextPattern.test(cls)) {
          const line = (node.loc as { start?: { line?: number } } | undefined)?.start?.line ?? 0;
          violations.push(`${rel}:${line}: hardcoded white text on <Button>: ${cls}`);
        }
      });
    }
    expect(violations).toEqual([]);

    const styles = readFileSync(resolve(rendererRoot, "styles.css"), "utf8");
    const welcomeButtonBlocks = [
      ...styles.matchAll(/\.poracode-welcome-button[^{]*\{([^}]+)\}/g),
    ].map((match) => match[1] ?? "");
    expect(welcomeButtonBlocks.length).toBeGreaterThanOrEqual(3);
    for (const block of welcomeButtonBlocks) {
      expect(block).not.toMatch(/rgba\(\s*255\s*,\s*255\s*,\s*255|#fff(?:fff)?\b|\bwhite\b/i);
    }
  });

  it("routes boxed semantic alert callouts through InlineAlert", () => {
    const violations: string[] = [];
    const semanticBoxTags = new Set(["div", "p", "section", "aside"]);
    const roundedPattern = /(?:\brounded-(?:md|lg|xl|2xl|3xl|4xl)\b|\brounded-\[[^\]]+\])/;
    const borderPattern =
      /\bborder-(?:danger|warning|success)(?:-soft-foreground)?\/(?:\d+|\[[^\]]+\])/;
    const bgPattern = /\bbg-(?:danger|warning|success)(?:-soft)?(?:\/(?:\d+|\[[^\]]+\]))?/;
    const exemptPattern =
      /(?:\b(?:h-4|h-5|h-6|size-|rounded-full|hover:bg-|pointer-events-none)\b|\btext-\[(?:9|10)px\])/;
    for (const file of files) {
      const rel = relative(rendererRoot, file).replace(/\\/g, "/");
      if (rel === "components/common/InlineAlert.tsx") continue;
      const source = readFileSync(file, "utf8");
      if (!borderPattern.test(source)) continue;
      const ast = parse(source, { sourceType: "module", plugins: ["typescript", "jsx"] });
      walkAst(ast.program, (node) => {
        if (node.type !== "JSXOpeningElement") return;
        const tag = jsxName(node.name as Record<string, unknown>);
        if (!semanticBoxTags.has(tag)) return;
        const cls = classNameText(node, source);
        if (
          roundedPattern.test(cls) &&
          borderPattern.test(cls) &&
          bgPattern.test(cls) &&
          /\b(?:px-|p-|py-)/.test(cls) &&
          !exemptPattern.test(cls)
        ) {
          const line = (node.loc as { start?: { line?: number } } | undefined)?.start?.line ?? 0;
          violations.push(
            `${rel}:${line}: use <InlineAlert> instead of hand-rolled callout (${cls.slice(0, 90)})`,
          );
        }
      });
    }
    expect(violations).toEqual([]);
  });
});
