import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  discoverRustWorkspace,
  findSiblingUnitTests,
  hostCompatibleRustCrate,
  parseArgs,
  planChangedChecks,
} from "./check-changed.mjs";

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));
const CHECK_CHANGED_SCRIPT = fileURLToPath(new URL("./check-changed.mjs", import.meta.url));

function tempRepo(t) {
  const root = fs.mkdtempSync(join(os.tmpdir(), "check-changed-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function write(root, relPath, contents = "") {
  const abs = join(root, relPath);
  fs.mkdirSync(dirname(abs), { recursive: true });
  fs.writeFileSync(abs, contents);
}

await test("parseArgs handles flags and rejects invalid usage", () => {
  assert.deepEqual(parseArgs([]), {
    since: null,
    reuse: false,
    dryRun: false,
    format: false,
    help: false,
  });
  assert.deepEqual(
    parseArgs(["--since", "origin/master", "--reuse-passed", "--dry-run", "--format"]),
    {
      since: "origin/master",
      reuse: true,
      dryRun: true,
      format: true,
      help: false,
    },
  );
  assert.equal(parseArgs(["--since=HEAD~1"]).since, "HEAD~1");
  assert.throws(() => parseArgs(["--since"]), /requires a git ref/u);
  assert.throws(() => parseArgs(["--since", "a", "--since", "b"]), /only once/u);
  assert.throws(() => parseArgs(["--unknown"]), /Unknown argument/u);
});

await test("discovers workspace Rust crates and filters foreign-OS-only crates", () => {
  const crates = discoverRustWorkspace(REPO_ROOT);
  const byName = new Map(crates.map((crate) => [crate.name, crate]));
  assert.equal(byName.get("poracode-hostd")?.dir, "native/hostd");
  assert.equal(byName.get("poracode-paths")?.dir, "native/crates/poracode-paths");
  assert.equal(byName.get("poracode-wslexec")?.dir, "native/wslexec");

  assert.equal(hostCompatibleRustCrate("poracode-wslexec", "win32"), false);
  assert.equal(hostCompatibleRustCrate("poracode-wslfs", "darwin"), false);
  assert.equal(hostCompatibleRustCrate("poracode-wslexec", "linux"), true);
  assert.equal(hostCompatibleRustCrate("poracode-pty-job-owner", "win32"), true);
  assert.equal(hostCompatibleRustCrate("poracode-pty-job-owner", "linux"), false);
  assert.equal(hostCompatibleRustCrate("poracode-hostd", "win32"), true);
  assert.equal(hostCompatibleRustCrate("poracode-hostd", "darwin"), true);
});

await test("selects only direct and sibling Vitest tests and skips unrelated suites", (t) => {
  const root = tempRepo(t);
  write(root, "src/feature/foo.ts", "export const foo = 1;\n");
  write(root, "src/feature/foo.test.ts", "export {};\n");
  write(root, "src/feature/foo.edge.test.tsx", "export {};\n");
  write(root, "src/feature/foo.perf.test.ts", "export {};\n");
  write(root, "src/feature/foo.chromium.test.tsx", "export {};\n");
  write(root, "src/feature/other.test.ts", "export {};\n");

  assert.deepEqual(findSiblingUnitTests(root, "src/feature/foo.ts"), [
    "src/feature/foo.edge.test.tsx",
    "src/feature/foo.test.ts",
  ]);

  write(root, "scripts/provider-isolation-audit.mjs", "// stub\n");
  const plan = planChangedChecks([{ path: "src/feature/foo.ts", status: "modified" }], root, {
    platform: "win32",
  });
  assert.deepEqual(plan.formatFiles, ["src/feature/foo.ts"]);
  assert.deepEqual(plan.lintFiles, ["src/feature/foo.ts"]);
  assert.deepEqual(plan.typeAwareLintFiles, ["src/feature/foo.ts"]);
  assert.equal(plan.runTypecheck, true);
  assert.equal(plan.runArchitectureCheck, false);
  assert.equal(plan.runProviderIsolationAudit, true);
  assert.deepEqual(plan.vitestFiles, ["src/feature/foo.edge.test.tsx", "src/feature/foo.test.ts"]);
  assert.deepEqual(plan.nodeTests, []);
  assert.equal(plan.rust.touched, false);
  assert.ok(plan.ciAlsoRuns.some((line) => line.includes("6-shard Vitest")));
});

await test("Rust-only changes skip JS typecheck and defer foreign-OS crates to CI without WSL", (t) => {
  const root = tempRepo(t);
  write(
    root,
    "native/Cargo.toml",
    '[workspace]\nmembers = ["hostd", "wslexec", "pty-job-owner"]\n',
  );
  write(root, "native/hostd/Cargo.toml", '[package]\nname = "poracode-hostd"\n');
  write(root, "native/hostd/src/lib.rs", "pub fn a() {}\n");
  write(root, "native/wslexec/Cargo.toml", '[package]\nname = "poracode-wslexec"\n');
  write(root, "native/wslexec/src/main.rs", "fn main() {}\n");
  write(root, "native/pty-job-owner/Cargo.toml", '[package]\nname = "poracode-pty-job-owner"\n');
  write(root, "native/pty-job-owner/src/main.rs", "fn main() {}\n");
  write(root, "scripts/rust-review.mjs", "// stub\n");

  const winPlan = planChangedChecks(
    [
      { path: "native/hostd/src/lib.rs", status: "modified" },
      { path: "native/wslexec/src/main.rs", status: "modified" },
    ],
    root,
    { platform: "win32" },
  );
  assert.equal(winPlan.runTypecheck, false);
  assert.equal(winPlan.runArchitectureCheck, false);
  assert.deepEqual(winPlan.vitestFiles, []);
  assert.deepEqual(winPlan.lintFiles, []);
  assert.equal(winPlan.rust.touched, true);
  assert.deepEqual(winPlan.rust.fmtFiles, [
    "native/hostd/src/lib.rs",
    "native/wslexec/src/main.rs",
  ]);
  assert.equal(winPlan.rust.review, true);
  assert.deepEqual(winPlan.rust.packages, ["poracode-hostd"]);
  assert.deepEqual(winPlan.rust.skippedForeignPackages, ["poracode-wslexec"]);
  assert.ok(winPlan.ciAlsoRuns.some((line) => line.includes("poracode-wslexec")));
  assert.ok(winPlan.ciAlsoRuns.some((line) => line.includes("real WSL2")));

  const linuxPlan = planChangedChecks(
    [
      { path: "native/wslexec/src/main.rs", status: "modified" },
      { path: "native/pty-job-owner/src/main.rs", status: "modified" },
    ],
    root,
    { platform: "linux" },
  );
  assert.deepEqual(linuxPlan.rust.packages, ["poracode-wslexec"]);
  assert.deepEqual(linuxPlan.rust.skippedForeignPackages, ["poracode-pty-job-owner"]);
});

await test("docs-only and script-only edits run only their fast checks and node tests", (t) => {
  const root = tempRepo(t);
  write(root, "AGENTS.md", "# Rules\n");
  write(root, "scripts/agent-docs-integrity.test.mjs", "// test\n");
  write(root, "scripts/lib/native-helper-prepare.mjs", "export const x = 1;\n");
  write(root, "scripts/native-helper-prepare.test.mjs", "// test\n");

  const docsPlan = planChangedChecks([{ path: "AGENTS.md", status: "modified" }], root);
  assert.equal(docsPlan.runTypecheck, false);
  assert.equal(docsPlan.runArchitectureCheck, false);
  assert.deepEqual(docsPlan.formatFiles, ["AGENTS.md"]);
  assert.deepEqual(docsPlan.vitestFiles, []);
  assert.deepEqual(docsPlan.nodeTests, ["scripts/agent-docs-integrity.test.mjs"]);

  const scriptPlan = planChangedChecks(
    [{ path: "scripts/lib/native-helper-prepare.mjs", status: "modified" }],
    root,
  );
  assert.equal(scriptPlan.runTypecheck, false);
  assert.equal(scriptPlan.runArchitectureCheck, false);
  assert.deepEqual(scriptPlan.lintFiles, ["scripts/lib/native-helper-prepare.mjs"]);
  assert.deepEqual(scriptPlan.nodeTests, ["scripts/native-helper-prepare.test.mjs"]);
});

await test("CLI --dry-run inspects a git checkout without running commands", (t) => {
  const root = tempRepo(t);
  write(root, "AGENTS.md", "# Initial\n");
  write(root, "scripts/agent-docs-integrity.test.mjs", "// test\n");
  execFileSync("git", ["init", "--quiet"], { cwd: root });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: root });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: root });
  execFileSync("git", ["add", "-A"], { cwd: root });
  execFileSync("git", ["commit", "--quiet", "--no-gpg-sign", "-m", "init"], { cwd: root });

  write(root, "AGENTS.md", "# Updated\n");
  const output = execFileSync(process.execPath, [CHECK_CHANGED_SCRIPT, "--dry-run"], {
    cwd: root,
    encoding: "utf8",
  });
  assert.match(output, /\(dry-run\) Selected:.*fmt:check.*node --test/u);
});

await test("CLI --reuse-passed reuses a passing receipt and invalidates on edits", (t) => {
  const root = tempRepo(t);
  const logFile = join(tempRepo(t), "runs.log");
  write(root, ".nvmrc", "26.13.0\n");
  write(
    root,
    "scripts/node-version-pin.test.mjs",
    `import test from "node:test";\nimport fs from "node:fs";\nvoid test("pin", () => { fs.appendFileSync(${JSON.stringify(logFile)}, "run\\n"); });\n`,
  );
  execFileSync("git", ["init", "--quiet"], { cwd: root });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: root });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: root });
  execFileSync("git", ["add", "-A"], { cwd: root });
  execFileSync("git", ["commit", "--quiet", "--no-gpg-sign", "-m", "init"], { cwd: root });

  write(root, ".nvmrc", "26.13.1\n");
  const first = execFileSync(process.execPath, [CHECK_CHANGED_SCRIPT], {
    cwd: root,
    encoding: "utf8",
  });
  assert.match(first, /PASSED node --test/u);
  assert.equal(fs.readFileSync(logFile, "utf8").trim().split("\n").length, 1);

  const reused = execFileSync(process.execPath, [CHECK_CHANGED_SCRIPT, "--reuse-passed"], {
    cwd: root,
    encoding: "utf8",
  });
  assert.match(reused, /Reusing passing verification/u);
  assert.equal(fs.readFileSync(logFile, "utf8").trim().split("\n").length, 1);

  // Modifying the input invalidates the receipt even with --reuse-passed.
  write(root, ".nvmrc", "26.13.2\n");
  const rerun = execFileSync(process.execPath, [CHECK_CHANGED_SCRIPT, "--reuse-passed"], {
    cwd: root,
    encoding: "utf8",
  });
  assert.match(rerun, /PASSED node --test/u);
  assert.equal(fs.readFileSync(logFile, "utf8").trim().split("\n").length, 2);
});
