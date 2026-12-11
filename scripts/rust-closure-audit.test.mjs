import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { after, test } from "node:test";
import { PHASE_ALLOWLIST, runClosureAudit } from "./rust-closure-audit.mjs";

const repoRoot = join(import.meta.dirname, "..");
const auditScript = join(repoRoot, "scripts/rust-closure-audit.mjs");
const tempDirs = [];

after(() => {
  for (const directory of tempDirs.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function tempDir(prefix = "poracode-rust-closure-") {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(directory);
  return directory;
}

function writeFixtureFile(root, relativePath, contents) {
  const path = join(root, relativePath);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, contents);
}

const COMPLIANT_ENDGAME = `# Rust migration endgame

Rust \`hostdb-writer\` runs migrations and two runtime-event \`--serve\` operations.
Every other write still uses the in-process better-sqlite3 handle; \`hostd\` is
packaged but not yet launched, and \`writerHandoffExecutor.ts\` has no production
importer.
`;

function cleanFixture() {
  const root = tempDir();
  writeFixtureFile(
    root,
    "native/Cargo.toml",
    `[workspace]
members = [
  "bin-a",
  "crates/poracode-lib",
]
`,
  );
  writeFixtureFile(
    root,
    "native/bin-a/Cargo.toml",
    `[package]
name = "bin-a"

[dependencies]
poracode-lib = { path = "../crates/poracode-lib" }
`,
  );
  writeFixtureFile(
    root,
    "native/crates/poracode-lib/Cargo.toml",
    `[package]
name = "poracode-lib"
`,
  );
  writeFixtureFile(root, "scripts/build-desktop-artifact.mjs", "// fixture packaging script\n");
  writeFixtureFile(root, ".agents/docs/rust-migration-endgame.md", COMPLIANT_ENDGAME);
  writeFixtureFile(root, "src/index.ts", "export const ok = true;\n");
  return root;
}

const EXPECTED_GAP_IDS = Object.freeze([
  "binary:poracode-hostd",
  "crate:poracode-custody",
  "crate:poracode-hello",
  "test-only-ts:src/host/db/writerHandoffExecutor.ts",
]);

void test("default audit passes on this repository with the documented gaps allowlisted", () => {
  const report = runClosureAudit({ repoRoot });
  assert.equal(
    report.ok,
    true,
    `unexpected blocking findings: ${report.blocking.map((f) => f.id).join(", ")}`,
  );
  assert.deepEqual(
    report.findings.map((finding) => finding.id),
    EXPECTED_GAP_IDS,
  );
  for (const finding of report.findings) {
    assert.equal(finding.allowlisted, true, finding.id);
    assert.equal(finding.closingPhase, PHASE_ALLOWLIST[finding.id]);
  }
});

void test("strict audit fails while the allowlisted gaps remain", () => {
  const report = runClosureAudit({ repoRoot, strict: true });
  assert.equal(report.ok, false);
  assert.deepEqual(
    report.blocking.map((finding) => finding.id),
    EXPECTED_GAP_IDS,
  );
});

void test("phase gating passes phase 0 and fails phase 3 on the Phase 3 gaps", () => {
  const phase0 = runClosureAudit({ repoRoot, phase: 0 });
  assert.equal(phase0.ok, true);
  assert.deepEqual(phase0.blocking, []);

  const phase2 = runClosureAudit({ repoRoot, phase: 2 });
  assert.equal(phase2.ok, true);

  const phase3 = runClosureAudit({ repoRoot, phase: 3 });
  assert.equal(phase3.ok, false);
  assert.deepEqual(
    phase3.blocking.map((finding) => finding.id),
    ["test-only-ts:src/host/db/writerHandoffExecutor.ts"],
  );

  const expectedAtOrBelowPhase4 = Object.entries(PHASE_ALLOWLIST)
    .filter(([, closingPhase]) => closingPhase <= 4)
    .map(([id]) => id)
    .sort();
  const phase4 = runClosureAudit({ repoRoot, phase: 4 });
  assert.deepEqual(
    phase4.blocking.map((finding) => finding.id),
    expectedAtOrBelowPhase4,
  );
});

void test("a retired rollout flag cannot be reintroduced", () => {
  const root = cleanFixture();
  writeFixtureFile(
    root,
    "src/index.ts",
    'export const disabled = process.env.PORACODE_CONTROLLED_POSIX_EXECD === "0";\n',
  );

  const report = runClosureAudit({ repoRoot: root });
  assert.equal(report.ok, false);
  assert.deepEqual(
    report.blocking.map((finding) => finding.id),
    ["flag:PORACODE_CONTROLLED_POSIX_EXECD"],
  );
});

void test("a reintroduced PORACODE_RUST_MIGRATE flag fails the default audit", () => {
  const root = cleanFixture();
  writeFixtureFile(
    root,
    "src/index.ts",
    'export const disabled = process.env.PORACODE_RUST_MIGRATE === "0";\n',
  );

  const report = runClosureAudit({ repoRoot: root });
  assert.equal(report.ok, false);
  assert.deepEqual(
    report.blocking.map((finding) => finding.id),
    ["flag:PORACODE_RUST_MIGRATE"],
  );
});

void test("an unlisted zero-dependent crate fails the default audit", () => {
  const root = cleanFixture();
  writeFixtureFile(
    root,
    "native/Cargo.toml",
    `[workspace]
members = [
  "bin-a",
  "crates/poracode-lib",
  "crates/poracode-orphan",
]
`,
  );
  writeFixtureFile(
    root,
    "native/crates/poracode-orphan/Cargo.toml",
    `[package]
name = "poracode-orphan"
`,
  );

  const report = runClosureAudit({ repoRoot: root });
  assert.equal(report.ok, false);
  assert.deepEqual(
    report.blocking.map((finding) => finding.id),
    ["crate:poracode-orphan"],
  );
});

void test("doc status drift fails the default audit", () => {
  const root = cleanFixture();
  writeFixtureFile(
    root,
    ".agents/docs/rust-migration-endgame.md",
    `${COMPLIANT_ENDGAME}
MCP relay modes remain qualified JavaScript fallbacks.
`,
  );

  const report = runClosureAudit({ repoRoot: root });
  assert.equal(report.ok, false);
  assert.deepEqual(
    report.blocking.map((finding) => finding.id),
    ["doc:mcp-relay-js-fallback"],
  );
});

void test("an unqualified live writer-handoff claim fails the default audit", () => {
  const root = cleanFixture();
  writeFixtureFile(
    root,
    ".agents/docs/rust-migration-endgame.md",
    `# Rust migration endgame

Rust \`hostdb-writer\` has live \`--serve\` writes for every write.
`,
  );

  const report = runClosureAudit({ repoRoot: root });
  assert.equal(report.ok, false);
  assert.deepEqual(
    report.blocking.map((finding) => finding.id),
    ["doc:writer-handoff-live-unqualified"],
  );
});

void test("a packaged binary with no production reference is allowlisted by default", () => {
  const root = cleanFixture();
  writeFixtureFile(
    root,
    "scripts/build-desktop-artifact.mjs",
    'const hostdResources = "resources/hostd";\n',
  );

  const report = runClosureAudit({ repoRoot: root });
  assert.equal(report.ok, true);
  assert.deepEqual(
    report.findings.map((finding) => finding.id),
    ["binary:poracode-hostd"],
  );
  assert.equal(report.findings[0].closingPhase, 5);
});

void test("CLI emits JSON and exits nonzero for an unlisted gap", () => {
  const root = cleanFixture();
  writeFixtureFile(
    root,
    "native/Cargo.toml",
    `[workspace]
members = [
  "bin-a",
  "crates/poracode-lib",
  "crates/poracode-orphan",
]
`,
  );
  writeFixtureFile(
    root,
    "native/crates/poracode-orphan/Cargo.toml",
    `[package]
name = "poracode-orphan"
`,
  );

  const result = spawnSync(process.execPath, [auditScript, "--json", "--root", root], {
    encoding: "utf8",
  });
  assert.equal(result.status, 1, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.ok, false);
  assert.deepEqual(
    report.blocking.map((finding) => finding.id),
    ["crate:poracode-orphan"],
  );
});
