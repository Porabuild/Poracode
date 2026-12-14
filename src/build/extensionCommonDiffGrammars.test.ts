import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build, type Plugin, type Rolldown } from "vite";
import { describe, expect, it } from "vitest";
import { extensionCommonDiffGrammars } from "./extensionCommonDiffGrammars";

// `@git-diff-view` owns its lowlight dependency, so resolve it from there.
const require = createRequire(import.meta.url);
const LOWLIGHT_ENTRY = createRequire(require.resolve("@git-diff-view/lowlight")).resolve(
  "lowlight",
);

/** Builds an entry that registers lowlight's `all` grammars, as `@git-diff-view` does. */
async function registeredGrammars(plugins: Plugin[]): Promise<string[]> {
  const root = mkdtempSync(join(tmpdir(), "poracode-diff-grammars-"));
  try {
    const entry = join(root, "entry.ts");
    writeFileSync(
      entry,
      `import { all } from ${JSON.stringify(LOWLIGHT_ENTRY)}; (globalThis as { grammars?: unknown }).grammars = Object.keys(all);`,
    );
    const result = await build({
      configFile: false,
      root: join(import.meta.dirname, "..", ".."),
      logLevel: "silent",
      plugins,
      build: { write: false, minify: false, rolldownOptions: { input: entry } },
    });
    const code = (Array.isArray(result) ? result : "output" in result ? [result] : [])
      .flatMap((output) => output.output)
      .filter((item): item is Rolldown.OutputChunk => item.type === "chunk")
      .map((chunk) => chunk.code)
      .join("\n");
    return ["Python", "TypeScript", "Haskell", "Erlang"].filter((name) =>
      new RegExp(`name:\\s*["']${name}["']`, "u").test(code),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("extension diff grammars", () => {
  it("bundles only highlight.js's common grammars into the extension", async () => {
    expect(await registeredGrammars([])).toEqual(["Python", "TypeScript", "Haskell", "Erlang"]);
    expect(await registeredGrammars([extensionCommonDiffGrammars()])).toEqual([
      "Python",
      "TypeScript",
    ]);
  }, 60_000);
});
