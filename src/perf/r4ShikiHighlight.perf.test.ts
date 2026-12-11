/**
 * R4 — Shiki syntax highlight main-thread block time.
 *
 * Real module: `src/renderer/components/thread/ChatPane/parts/items/shikiClient.ts`
 * with real repository TypeScript as input.
 *
 * Baseline (RESULTS.md): 100 KiB = 201 ms, 1 MiB = 1,937 ms synchronous.
 * Post-fix (Phase 1 R4): bodies past `MAX_HIGHLIGHT_CHARS` fall back to plain
 * text without tokenizing, so the oversized cases must stay in the
 * sub-millisecond range while ordinary blocks keep highlighting.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import {
  ensureLanguage,
  getShikiHighlighter,
  highlightLoadedCode,
  MAX_HIGHLIGHT_CHARS,
} from "@/renderer/components/thread/ChatPane/parts/items/shikiClient";
import { measure, perfReps, report } from "./benchUtil";

const REPO_ROOT = resolve(import.meta.dirname, "../..");

function repoTypeScript(targetUnits: number): string {
  const parts: string[] = [];
  let length = 0;
  const stack = [join(REPO_ROOT, "src/supervisor"), join(REPO_ROOT, "src/renderer/state")];
  while (stack.length > 0 && length < targetUnits) {
    const dir = stack.shift()!;
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) stack.push(path);
      else if (
        name.endsWith(".ts") &&
        !name.endsWith(".perf.test.ts") &&
        !name.endsWith(".test.ts")
      ) {
        const text = readFileSync(path, "utf8");
        parts.push(text);
        length += text.length;
        if (length >= targetUnits) break;
      }
    }
  }
  return parts.join("\n").slice(0, targetUnits);
}

describe("R4 shiki highlight", () => {
  beforeAll(async () => {
    await getShikiHighlighter();
    await ensureLanguage("typescript");
    // Compile the grammar and warm the JIT before the sampled runs.
    highlightLoadedCode(repoTypeScript(8 * 1024), "typescript", "github-dark");
  });

  it("keeps highlighting ordinary TypeScript blocks", () => {
    const source = repoTypeScript(8 * 1024);
    const result = highlightLoadedCode(source, "typescript", "github-dark");
    expect(result?.html).toBeTypeOf("string");
    expect(result!.html!.length).toBeGreaterThan(source.length);
  });

  it("falls back to plain text immediately for 100 KiB and 1 MiB bodies", () => {
    const source = repoTypeScript(1024 * 1024);
    expect(source.length).toBe(1024 * 1024);
    expect(MAX_HIGHLIGHT_CHARS).toBeLessThan(100 * 1024);

    for (const sourceUnits of [100 * 1024, 1024 * 1024]) {
      const body = source.slice(0, sourceUnits);
      const measured = measure(
        () => {
          expect(highlightLoadedCode(body, "typescript", "github-dark")).toEqual({ html: null });
        },
        perfReps(),
        { collectBeforeEachRun: true },
      );
      report("r4-shiki-highlight-plain-fallback", {
        inputs: { sourceUnits, maxHighlightChars: MAX_HIGHLIGHT_CHARS, runs: perfReps() },
        blockMs: measured,
      });
      // Baseline was 201 ms / 1,937 ms; the cap is a length check plus a
      // return. 5 ms absorbs scheduler noise without allowing tokenization.
      expect(measured.median).toBeLessThan(5);
    }
  });
});
