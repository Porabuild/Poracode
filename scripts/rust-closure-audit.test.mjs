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

void test("default audit passes on this repository with no findings", () => {
  const report = runClosureAudit({ repoRoot });
  assert.equal(
    report.ok,
    true,
    `unexpected blocking findings: ${report.blocking.map((f) => f.id).join(", ")}`,
  );
  assert.deepEqual(report.findings, []);
  assert.deepEqual(PHASE_ALLOWLIST, {});
});

void test("strict audit passes on this repository with no findings", () => {
  const report = runClosureAudit({ repoRoot, strict: true });
  assert.equal(report.ok, true);
  assert.deepEqual(report.findings, []);
  assert.deepEqual(report.blocking, []);
});

void test("phase gating passes every phase, including phase 5", () => {
  for (const phase of [0, 2, 4, 5]) {
    const report = runClosureAudit({ repoRoot, phase });
    assert.equal(
      report.ok,
      true,
      `phase ${phase} blocking findings: ${report.blocking.map((f) => f.id).join(", ")}`,
    );
    assert.deepEqual(report.blocking, []);
  }
});

void test("the IPC token is distinct from the retired IPC rollout flag", () => {
  const root = cleanFixture();
  const token = "delete process.env.PORACODE_HOSTD_FRAMED_IPC_TOKEN;\n";
  writeFixtureFile(root, "src/index.ts", token);
  assert.deepEqual(runClosureAudit({ repoRoot: root }).blocking, []);

  writeFixtureFile(
    root,
    "src/index.ts",
    token + "export const flag = process.env.PORACODE_HOSTD_FRAMED_IPC;\n",
  );
  const { blocking } = runClosureAudit({ repoRoot: root });
  assert.equal(blocking.length, 1);
  assert.equal(blocking[0].id, "flag:PORACODE_HOSTD_FRAMED_IPC");
  assert.equal(blocking[0].reference, "src/index.ts:2");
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

void test("a packaged binary with no production reference fails the default audit", () => {
  const root = cleanFixture();
  writeFixtureFile(
    root,
    "scripts/build-desktop-artifact.mjs",
    'const hostdResources = "resources/hostd";\n',
  );

  const report = runClosureAudit({ repoRoot: root });
  assert.equal(report.ok, false);
  assert.deepEqual(
    report.blocking.map((finding) => finding.id),
    ["binary:poracode-hostd"],
  );
  assert.equal(report.findings[0].allowlisted, false);
  assert.equal(report.findings[0].closingPhase, null);
});

void test("a production launcher reference closes the packaged binary gap", () => {
  const root = cleanFixture();
  writeFixtureFile(
    root,
    "scripts/build-desktop-artifact.mjs",
    'const hostdResources = "resources/hostd";\n',
  );
  writeFixtureFile(
    root,
    "src/shared/host/hostd/HostdClient.ts",
    'export const HOSTD_BINARY = "poracode-hostd";\n',
  );

  const report = runClosureAudit({ repoRoot: root });
  assert.equal(report.ok, true);
  assert.deepEqual(report.findings, []);
});

void test("a native crate production launcher reference satisfies packaged helper checks while self-crate or cfg(test) refs block", () => {
  const root = cleanFixture();
  writeFixtureFile(
    root,
    "native/Cargo.toml",
    `[workspace]
members = [
  "hostd",
  "execd",
]
`,
  );
  writeFixtureFile(
    root,
    "native/hostd/Cargo.toml",
    `[package]
name = "hostd"
`,
  );
  writeFixtureFile(
    root,
    "native/execd/Cargo.toml",
    `[package]
name = "execd"
`,
  );
  writeFixtureFile(
    root,
    "scripts/build-desktop-artifact.mjs",
    'const execdResources = "resources/execd";\n',
  );
  writeFixtureFile(
    root,
    "native/execd/src/main.rs",
    'pub const SELF_NAME: &str = "poracode-execd";\n',
  );
  writeFixtureFile(
    root,
    "native/hostd/src/lib.rs",
    `pub fn ok() {}
#[cfg(test)]
mod tests {
  const TEST_ONLY: &str = "poracode-execd";
}
`,
  );

  const blocked = runClosureAudit({ repoRoot: root });
  assert.equal(blocked.ok, false);
  assert.deepEqual(
    blocked.blocking.map((finding) => finding.id),
    ["binary:poracode-execd"],
  );

  writeFixtureFile(
    root,
    "native/hostd/src/lib.rs",
    'pub const EXECD_BIN: &str = "poracode-execd";\n',
  );
  const passed = runClosureAudit({ repoRoot: root });
  assert.equal(passed.ok, true);
  assert.deepEqual(passed.findings, []);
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

void test("an unreachable src/supervisor file fails the closure audit while reachable entrypoints pass", () => {
  const root = cleanFixture();
  writeFixtureFile(
    root,
    "tsdown.config.ts",
    `export default [{ entry: { sidecarEntry: "src/supervisor/sidecar/main.ts" } }];\n`,
  );
  writeFixtureFile(
    root,
    "src/supervisor/sidecar/main.ts",
    `import { helper } from "../helper";\nexport const run = () => helper();\n`,
  );
  writeFixtureFile(root, "src/supervisor/helper.ts", `export const helper = () => 1;\n`);

  const passed = runClosureAudit({ repoRoot: root });
  assert.equal(passed.ok, true);
  assert.deepEqual(passed.findings, []);

  writeFixtureFile(root, "src/supervisor/orphan.ts", `export const unused = true;\n`);
  const failed = runClosureAudit({ repoRoot: root });
  assert.equal(failed.ok, false);
  assert.deepEqual(
    failed.blocking.map((finding) => finding.id),
    ["supervisor-orphan:src/supervisor/orphan.ts"],
  );
});

void test("an external non-test import into src/supervisor fails the closure audit", () => {
  const root = cleanFixture();
  writeFixtureFile(
    root,
    "tsdown.config.ts",
    `export default [{ entry: { sidecarEntry: "src/supervisor/sidecar/main.ts" } }];\n`,
  );
  writeFixtureFile(root, "src/supervisor/sidecar/main.ts", `export const ok = true;\n`);
  writeFixtureFile(
    root,
    "src/shared/leak.ts",
    `import { ok } from "@/supervisor/sidecar/main";\nexport const leaked = ok;\n`,
  );

  const report = runClosureAudit({ repoRoot: root });
  assert.equal(report.ok, false);
  assert.deepEqual(
    report.blocking.map((finding) => finding.id),
    ["external-supervisor-import:src/shared/leak.ts"],
  );
});

void test("retired subtrees and @agentclientprotocol/sdk dependency cannot be reintroduced", () => {
  const root = cleanFixture();
  writeFixtureFile(
    root,
    "tsdown.config.ts",
    `export default [{ entry: { sidecarEntry: "src/supervisor/sidecar/main.ts" } }];\n`,
  );
  writeFixtureFile(
    root,
    "src/supervisor/sidecar/main.ts",
    `import "@agentclientprotocol/sdk";\nexport const ok = true;\n`,
  );
  writeFixtureFile(root, "src/supervisor/agents/acp/session.ts", `export const acp = true;\n`);
  writeFixtureFile(root, "src/main/ssh-host/SshConnectionManager.ts", `export const ssh = true;\n`);
  writeFixtureFile(root, "src/main/ssh/sshEnvironmentSupervisor.ts", `export const sup = true;\n`);
  writeFixtureFile(
    root,
    "src/main/computer-use-host/ComputerUseMcpIngress.ts",
    `export const cu = true;\n`,
  );
  writeFixtureFile(
    root,
    "src/shared/host/computer-use/drivers/helper.ts",
    `export const cuHelper = true;\n`,
  );
  writeFixtureFile(root, "src/server/relay/relayServer.ts", `export const relay = true;\n`);
  writeFixtureFile(root, "src/main/supervisor/capturedRuntime.ts", `export const cap = true;\n`);
  writeFixtureFile(
    root,
    "src/shared/host/supervisor/stopSupervisorChild.ts",
    `export const stop = true;\n`,
  );
  writeFixtureFile(
    root,
    "src/main/leak.ts",
    `import { ssh } from "@/main/ssh-host/SshConnectionManager";\nexport const x = ssh;\n`,
  );
  writeFixtureFile(
    root,
    "package.json",
    JSON.stringify({ dependencies: { "@agentclientprotocol/sdk": "2.12.0" } }),
  );

  const report = runClosureAudit({ repoRoot: root });
  assert.equal(report.ok, false);
  assert.deepEqual(
    report.blocking.map((finding) => finding.id),
    [
      "retired-dependency:@agentclientprotocol/sdk:package.json",
      "retired-dependency:@agentclientprotocol/sdk:src/supervisor/sidecar/main.ts",
      "retired-import:src/main/leak.ts",
      "retired-subtree:src/main/computer-use-host",
      "retired-subtree:src/main/ssh",
      "retired-subtree:src/main/ssh-host",
      "retired-subtree:src/main/supervisor",
      "retired-subtree:src/server/relay",
      "retired-subtree:src/shared/host/computer-use",
      "retired-subtree:src/shared/host/supervisor",
      "retired-subtree:src/supervisor/agents/acp",
      "supervisor-orphan:src/supervisor/agents/acp/session.ts",
    ],
  );
});

void test("packages/ non-test modules are scanned while node_modules, dist, build, and test directories are excluded", () => {
  const root = cleanFixture();
  writeFixtureFile(
    root,
    "packages/demo/src/index.ts",
    `import { helper } from "@/supervisor/helper";\nexport const leaked = helper;\n`,
  );
  writeFixtureFile(
    root,
    "packages/demo/node_modules/ignored/index.ts",
    `import "@agentclientprotocol/sdk";\n`,
  );
  writeFixtureFile(
    root,
    "packages/demo/dist/index.mjs",
    `import { helper } from "@/supervisor/helper";\n`,
  );
  writeFixtureFile(root, "packages/demo/build/index.mjs", `import "@agentclientprotocol/sdk";\n`);
  writeFixtureFile(
    root,
    "packages/demo/tests/helper.ts",
    `import { helper } from "@/supervisor/helper";\n`,
  );
  writeFixtureFile(root, "packages/demo/test/helper.mjs", `import "@agentclientprotocol/sdk";\n`);

  const report = runClosureAudit({ repoRoot: root });
  assert.equal(report.ok, false);
  assert.deepEqual(
    report.blocking.map((finding) => finding.id),
    ["external-supervisor-import:packages/demo/src/index.ts"],
  );
});
