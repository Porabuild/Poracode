import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const MAP_PATH = join(REPO_ROOT, "scripts/ui-surface-map.json");
const STAGES_PATH = join(REPO_ROOT, "tests/native-e2e/mobileSmoke/stages.ts");

function extractWireLabStageIds() {
  const source = readFileSync(STAGES_PATH, "utf8");
  const ids = new Set();
  for (const match of source.matchAll(/^\s*id:\s*"([^"]+)",/gmu)) {
    ids.add(match[1]);
  }
  return ids;
}

void test("ui-surface-map.json references only real WireLab mobile smoke stages", () => {
  const doc = JSON.parse(readFileSync(MAP_PATH, "utf8"));
  const validStages = extractWireLabStageIds();
  assert.equal(doc.version, 1);
  assert.ok(doc.viewports.desktop && doc.viewports.mobile);
  assert.ok(Array.isArray(doc.surfaces) && doc.surfaces.length >= 10);

  const seenIds = new Set();
  for (const surface of doc.surfaces) {
    assert.ok(typeof surface.id === "string" && surface.id.length > 0);
    assert.ok(!seenIds.has(surface.id), `Duplicate surface id: ${surface.id}`);
    seenIds.add(surface.id);
    assert.ok(Array.isArray(surface.wireLabStages) && surface.wireLabStages.length > 0);
    for (const stageId of surface.wireLabStages) {
      assert.ok(
        validStages.has(stageId),
        `Surface "${surface.id}" references unknown WireLab stage "${stageId}"`,
      );
    }
    assert.ok(
      ["open-fixture-thread", "open-settings", "none"].includes(surface.openAction),
      `Invalid openAction on surface "${surface.id}": ${surface.openAction}`,
    );
    for (const prefix of surface.sourcePrefixes) {
      const normalized = prefix.replace(/\/+$/u, "");
      const abs = join(REPO_ROOT, normalized);
      let matched = existsSync(abs);
      if (!matched) {
        const parent = dirname(abs);
        const base = normalized.split("/").pop() ?? "";
        if (existsSync(parent)) {
          matched = readdirSync(parent).some((entry) => entry.startsWith(base));
        }
      }
      assert.ok(
        matched,
        `Surface "${surface.id}" sourcePrefix "${prefix}" matches no files in the repository`,
      );
    }
  }
});

void test("verify-surface CLI resolves --list and diff-mapped surfaces cleanly", async () => {
  const { execFileSync } = await import("node:child_process");
  const out = execFileSync(
    process.execPath,
    [join(REPO_ROOT, "scripts/verify-surface.mjs"), "--list"],
    {
      cwd: REPO_ROOT,
      encoding: "utf8",
    },
  );
  assert.match(out, /Available UI verification surfaces/);
  assert.match(out, /\btools\b/);
  assert.match(out, /\bapproval\b/);
  assert.match(out, /\bsettings\b/);

  // Verify diff-to-surface mapping and strict argument validation via the TS module directly.
  const probeScript = [
    'import assert from "node:assert/strict";',
    'import { loadSurfaceMap, parseVerifySurfaceArgs, selectSurfacesForChangedFiles } from "./tests/native-e2e/mobileSmoke/verifySurface.ts";',
    "const map = loadSurfaceMap();",
    'const wf = selectSurfacesForChangedFiles(["src/renderer/views/GitHubActionsView/index.tsx"], map);',
    'assert.deepEqual(wf.map((s) => s.id), ["workflow"]);',
    'const side = selectSurfacesForChangedFiles(["src/renderer/sidebar/Sidebar.tsx"], map);',
    'assert.deepEqual(side.map((s) => s.id), ["base"]);',
    'assert.throws(() => parseVerifySurfaceArgs(["--stages", "tools"]), /Unknown flag/);',
    'assert.throws(() => parseVerifySurfaceArgs(["--stage", ""]), /at least one/);',
  ].join("\n");
  execFileSync(
    process.execPath,
    [
      "--import",
      new URL("./remote-v3-ts-register.mjs", import.meta.url).href,
      "--no-warnings=ExperimentalWarning",
      "--input-type=module",
      "-e",
      probeScript,
    ],
    { cwd: REPO_ROOT, encoding: "utf8" },
  );
});
