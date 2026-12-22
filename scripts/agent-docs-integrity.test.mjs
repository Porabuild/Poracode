import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));

function collectAgentMarkdownFiles() {
  const files = ["AGENTS.md"];
  const docsDir = join(REPO_ROOT, ".agents/docs");
  for (const entry of readdirSync(docsDir, { withFileTypes: true })) {
    if (entry.isFile() && entry.name.endsWith(".md")) {
      files.push(`.agents/docs/${entry.name}`);
    }
  }
  const skillsDir = join(REPO_ROOT, ".agents/skills");
  for (const entry of readdirSync(skillsDir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      const skillFile = `.agents/skills/${entry.name}/SKILL.md`;
      if (existsSync(join(REPO_ROOT, skillFile))) {
        files.push(skillFile);
      }
    }
  }
  return files.sort();
}

void test("agent docs and skills have no broken local markdown links", () => {
  const broken = [];
  for (const relPath of collectAgentMarkdownFiles()) {
    const absDir = dirname(join(REPO_ROOT, relPath));
    const lines = readFileSync(join(REPO_ROOT, relPath), "utf8").split(/\r?\n/u);
    let inFence = false;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (/^\s*```/u.test(line)) {
        inFence = !inFence;
        continue;
      }
      if (inFence) continue;
      for (const match of line.matchAll(/\[[^\]]+\]\(([^)#\s]+)(?:#[^)]+)?\)/gu)) {
        const target = match[1];
        if (/^(?:https?:|mailto:|#)/u.test(target)) continue;
        // Skip example artifact output paths under tmp/.
        if (/^(?:\.\/)?tmp\//u.test(target)) continue;
        const resolvedFromDoc = resolve(absDir, target);
        const resolvedFromRoot = resolve(REPO_ROOT, target);
        if (!existsSync(resolvedFromDoc) && !existsSync(resolvedFromRoot)) {
          broken.push(`${relPath}:${i + 1} -> ${target}`);
        }
      }
    }
  }
  assert.deepEqual(broken, [], `Broken local markdown links:\n${broken.join("\n")}`);
});

// Named in current docs but absent from a checkout without being git-ignored.
const ABSENT_PATHS = new Set([
  // Built and downloaded by the release workflow.
  "resources/tui/manifest.json",
  // Named by the "Enforcement" section of agent-adapters.md, which another change rewrites.
  "src/supervisor/agents/acp/providerIsolation.test.ts",
]);

void test("agent docs and skills name only existing repository paths", () => {
  const repoPath =
    /^(?:src|native|scripts|tui|android|ios|tests|packaging|resources|website|protocol|docs|\.agents|\.github)\//u;
  const missing = [];
  for (const relPath of collectAgentMarkdownFiles()) {
    const lines = readFileSync(join(REPO_ROOT, relPath), "utf8").split(/\r?\n/u);
    // Finished plans keep the paths they had.
    if (lines.slice(0, 8).some((line) => line.startsWith("> Historical record"))) continue;
    let inFence = false;
    for (let i = 0; i < lines.length; i++) {
      if (/^\s*```/u.test(lines[i])) {
        inFence = !inFence;
        continue;
      }
      if (inFence) continue;
      for (const match of lines[i].matchAll(/`([^`\s]+)`/gu)) {
        // Drop `:line`, `#L1` and `::item` suffixes.
        const target = match[1].replace(/(?:::|[:#]L?\d).*$/u, "");
        if (!repoPath.test(target) || /[*<>{}$…]|\.\.\./u.test(target)) continue;
        if (ABSENT_PATHS.has(target) || existsSync(join(REPO_ROOT, target))) continue;
        missing.push({ at: `${relPath}:${i + 1}`, target: target.replace(/\/$/u, "") });
      }
    }
  }
  // Build outputs are git-ignored, mostly by directory patterns.
  const ignored = spawnSync("git", ["check-ignore", "--no-index", "--stdin"], {
    cwd: REPO_ROOT,
    input: missing.map(({ target }) => `${target}/\n`).join(""),
    encoding: "utf8",
  });
  assert.ok(ignored.status === 0 || ignored.status === 1, ignored.stderr);
  const outputs = new Set(ignored.stdout.split(/\r?\n/u));
  const broken = missing
    .filter(({ target }) => !outputs.has(`${target}/`))
    .map(({ at, target }) => `${at} -> ${target}`);
  assert.deepEqual(broken, [], `Missing repository paths:\n${broken.join("\n")}`);
});

void test("agent docs and skills reference only existing package scripts or workspace binaries", () => {
  const pkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8"));
  const scripts = new Set(Object.keys(pkg.scripts ?? {}));
  // Bun built-ins and installed CLI bins legitimately invoked via `bun run <name>`.
  const allowedBuiltins = new Set(["cross-env", "vitest", "tsc", "lint", "fmt", "--cwd"]);
  const missing = [];
  for (const relPath of collectAgentMarkdownFiles()) {
    const lines = readFileSync(join(REPO_ROOT, relPath), "utf8").split(/\r?\n/u);
    for (let i = 0; i < lines.length; i++) {
      for (const match of lines[i].matchAll(/\bbun run ([a-zA-Z0-9:_-]+)/gu)) {
        const name = match[1];
        if (!scripts.has(name) && !allowedBuiltins.has(name)) {
          missing.push(`${relPath}:${i + 1} -> bun run ${name}`);
        }
      }
    }
  }
  assert.deepEqual(missing, [], `Unknown bun run scripts:\n${missing.join("\n")}`);
});

void test("agent docs do not contain runaway whitespace-padded table bloat", () => {
  const bloated = [];
  for (const relPath of collectAgentMarkdownFiles()) {
    const text = readFileSync(join(REPO_ROOT, relPath), "utf8");
    const longSpaceRun = / {200,}/u.test(text);
    const excessSpaces = (text.match(/ {4,}/gu) ?? []).reduce((sum, run) => sum + run.length, 0);
    if (longSpaceRun || (text.length > 20_000 && excessSpaces / text.length > 0.25)) {
      bloated.push(`${relPath} (${text.length} bytes, ${excessSpaces} excess space bytes)`);
    }
  }
  assert.deepEqual(
    bloated,
    [],
    `Whitespace-bloated agent docs (convert wide tables to lists):\n${bloated.join("\n")}`,
  );
});

void test("repository root contains no stray screenshot images", () => {
  const stray = readdirSync(REPO_ROOT, { withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.(?:png|jpe?g|webp|gif)$/iu.test(entry.name))
    .map((entry) => entry.name);
  assert.deepEqual(stray, [], `Stray image files in repository root: ${stray.join(", ")}`);
});

function walkSrcFiles(fileNamePattern, onFile) {
  function walk(dir, relPrefix) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      const abs = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === "node_modules" || entry.name === "dist") continue;
        walk(abs, rel);
      } else if (fileNamePattern.test(entry.name)) {
        onFile(abs, rel);
      }
    }
  }
  walk(join(REPO_ROOT, "src"), "src");
}

void test("src tests contain no vitest/no-disabled-tests lint suppressions", () => {
  const hits = [];
  walkSrcFiles(/\.(?:test|spec)\.(?:ts|tsx|js|mjs)$/u, (abs, rel) => {
    const lines = readFileSync(abs, "utf8").split(/\r?\n/u);
    for (let i = 0; i < lines.length; i++) {
      if (/(?:oxlint|eslint)-disable[^\n]*vitest\/no-disabled-tests/u.test(lines[i])) {
        hits.push(`${rel}:${i + 1}: ${lines[i].trim()}`);
      }
    }
  });
  assert.deepEqual(
    hits,
    [],
    `Quarantined tests behind vitest/no-disabled-tests suppressions are forbidden:\n${hits.join("\n")}`,
  );
});

// Legacy imperative-ref components whose React Compiler bailout still relies on
// an existing exhaustive-deps disable. No new file may add one, and counts may
// only shrink (use React 19 useEffectEvent instead).
const EXHAUSTIVE_DEPS_BASELINE = {
  "src/renderer/components/layout/SplitPaneContainer.tsx": 1,
  "src/renderer/components/mobileComposer/useComposerKeyboard.ts": 3,
  "src/renderer/components/terminal/XTermSurface.tsx": 1,
  "src/renderer/components/thread/ThreadComposer.tsx": 2,
  "src/renderer/components/thread/ThreadDraftView.tsx": 1,
};

void test("src does not add new exhaustive-deps / exhaustive-effect-dependencies suppressions", () => {
  const counts = {};
  walkSrcFiles(/\.(?:ts|tsx|js|mjs)$/u, (abs, rel) => {
    const lines = readFileSync(abs, "utf8").split(/\r?\n/u);
    let n = 0;
    for (const line of lines) {
      if (/(?:oxlint|eslint)-disable[^\n]*exhaustive(?:-effect)?-dep/u.test(line)) n++;
    }
    if (n > 0) counts[rel] = n;
  });

  const regressions = [];
  for (const [file, count] of Object.entries(counts)) {
    const allowed = EXHAUSTIVE_DEPS_BASELINE[file] ?? 0;
    if (count > allowed) {
      regressions.push(`${file}: ${count} suppressions (baseline allows ${allowed})`);
    }
  }
  assert.deepEqual(
    regressions,
    [],
    `New exhaustive-deps suppressions are forbidden; use React 19 useEffectEvent:\n${regressions.join("\n")}`,
  );
});
