import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  buildCommand,
  changeBase,
  collectChanges,
  gitRoot,
  parseInvocation,
  runCommand,
  runLocalPlan,
  UsageError,
} from "./test-local.mjs";

const launcher = fileURLToPath(new URL("./test-local.mjs", import.meta.url));

function git(root, args) {
  return execFileSync("git", args, {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function tempDir(t, prefix = "test-local-") {
  const root = fs.mkdtempSync(join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function initRepoAt(root) {
  fs.mkdirSync(root, { recursive: true });
  git(root, ["init", "--quiet"]);
  git(root, ["config", "user.email", "test@example.com"]);
  git(root, ["config", "user.name", "Test"]);
  return fs.realpathSync(root);
}

function initRepo(t) {
  return initRepoAt(tempDir(t));
}

function write(root, path, contents = "") {
  const absolute = join(root, path);
  fs.mkdirSync(join(absolute, ".."), { recursive: true });
  fs.writeFileSync(absolute, contents);
}

function commitAll(root, message) {
  git(root, ["add", "-A"]);
  git(root, ["commit", "--quiet", "-m", message]);
}

function statusByPath(changes) {
  return Object.fromEntries(changes.map((change) => [change.path, change.status]));
}

// Strips the node binary, vitest entry, and optional gate wrapper.
function vitestArgs(plan, forwarded = []) {
  const { args } = buildCommand("/repo", plan, forwarded);
  return plan.mode === "files" ? args.slice(1) : args.slice(4);
}

await test("a clean checkout reports no changes", (t) => {
  const root = initRepo(t);
  write(root, "src/a.ts", "export const a = 1;\n");
  write(root, "src/a.test.ts", "// test\n");
  write(root, "docs/README.md", "# docs\n");
  commitAll(root, "initial");
  assert.deepEqual(collectChanges({ root }), []);
});

await test("working-tree changes include staged, unstaged, renamed, deleted, and untracked paths", (t) => {
  const root = initRepo(t);
  write(root, "src/a.ts", "export const a = 1;\n");
  write(root, "src/gone.ts", "export const gone = 1;\n");
  write(root, "src/old name.ts", "export const oldName = 1;\n");
  write(root, "src/staged-mod.ts", "export const stagedMod = 1;\n");
  commitAll(root, "initial");

  write(root, "src/a.ts", "export const a = 2;\n");
  write(root, "src/staged.ts", "export const staged = 1;\n");
  git(root, ["add", "src/staged.ts"]);
  write(root, "src/staged-mod.ts", "export const stagedMod = 2;\n");
  git(root, ["add", "src/staged-mod.ts"]);
  write(root, "src/staged-mod.ts", "export const stagedMod = 3;\n");
  git(root, ["rm", "--quiet", "src/gone.ts"]);
  git(root, ["mv", "src/old name.ts", "src/new name.ts"]);
  write(root, "src/untracked space.ts", "export const untracked = 1;\n");

  assert.deepEqual(statusByPath(collectChanges({ root })), {
    "src/a.ts": "modified",
    "src/gone.ts": "deleted",
    "src/new name.ts": "added",
    "src/old name.ts": "deleted",
    "src/staged-mod.ts": "modified",
    "src/staged.ts": "added",
    "src/untracked space.ts": "added",
  });
});

await test("--since uses the merge base and still includes working-tree and untracked changes", (t) => {
  const root = initRepo(t);
  write(root, "src/base.ts", "export const base = 1;\n");
  write(root, "src/committed.ts", "export const committed = 1;\n");
  write(root, "src/work.ts", "export const work = 1;\n");
  commitAll(root, "initial");
  git(root, ["tag", "baseline"]);

  write(root, "src/committed.ts", "export const committed = 2;\n");
  write(root, "src/staged-later.ts", "export const later = 1;\n");
  commitAll(root, "second");

  write(root, "src/work.ts", "export const work = 2;\n");
  write(root, "src/untracked later.ts", "export const laterUntracked = 1;\n");

  assert.deepEqual(statusByPath(collectChanges({ root, since: "baseline" })), {
    "src/committed.ts": "modified",
    "src/staged-later.ts": "added",
    "src/untracked later.ts": "added",
    "src/work.ts": "modified",
  });
});

await test("--since excludes incoming base changes during conflict resolution", (t) => {
  const root = initRepo(t);
  write(root, "shared.ts", "original\n");
  commitAll(root, "initial");
  const initial = git(root, ["rev-parse", "HEAD"]);
  git(root, ["checkout", "-qb", "upstream"]);
  write(root, "shared.ts", "upstream\n");
  write(root, "incoming.ts");
  commitAll(root, "base changes");
  const incoming = git(root, ["rev-parse", "HEAD"]);
  write(root, "later.ts");
  commitAll(root, "next base change");
  git(root, ["checkout", "-qb", "feature", initial]);
  write(root, "shared.ts", "branch\n");
  write(root, "feature.ts");
  commitAll(root, "feature");
  assert.equal(changeBase({ root, since: "upstream" }), initial);
  assert.throws(() => git(root, ["merge", "--no-edit", incoming]));
  assert.equal(changeBase({ root, since: "upstream" }), incoming);
  assert.equal(changeBase({ root, since: initial }), initial);
  assert.deepEqual(statusByPath(collectChanges({ root, since: incoming })), {
    "feature.ts": "added",
    "shared.ts": "modified",
  });
  write(root, "shared.ts", "resolved\n");
  git(root, ["add", "shared.ts"]);
  write(root, "extra.ts");
  const resolved = collectChanges({ root, since: "upstream" });
  assert.deepEqual(statusByPath(resolved), {
    "feature.ts": "added",
    "shared.ts": "modified",
    "extra.ts": "added",
  });
  write(root, "incoming.ts", "local edit\n");
  assert.equal(
    statusByPath(collectChanges({ root, since: "upstream" }))["incoming.ts"],
    "modified",
  );
  git(root, ["restore", "incoming.ts"]);
  git(root, ["commit", "--quiet", "--no-edit"]);
  assert.deepEqual(collectChanges({ root, since: "upstream" }), resolved);
});

await test("staged and unstaged diffs are unioned when they cancel", (t) => {
  const root = initRepo(t);
  write(root, "src/unit.ts", "export const unit = 1;\n");
  commitAll(root, "initial");

  write(root, "src/unit.ts", "export const unit = 2;\n");
  git(root, ["add", "src/unit.ts"]);
  write(root, "src/unit.ts", "export const unit = 1;\n");
  assert.deepEqual(statusByPath(collectChanges({ root })), { "src/unit.ts": "modified" });

  git(root, ["tag", "baseline"]);
  write(root, "src/unit.ts", "export const unit = 2;\n");
  commitAll(root, "second");
  write(root, "src/unit.ts", "export const unit = 1;\n");
  assert.deepEqual(statusByPath(collectChanges({ root, since: "baseline" })), {
    "src/unit.ts": "modified",
  });

  write(root, "src/unit.ts", "export const unit = 3;\n");
  git(root, ["add", "src/unit.ts"]);
  write(root, "src/unit.ts", "export const unit = 1;\n");
  assert.deepEqual(statusByPath(collectChanges({ root, since: "baseline" })), {
    "src/unit.ts": "modified",
  });
});

await test(
  "gitRoot preserves a repository path with a trailing space",
  { skip: process.platform === "win32" },
  (t) => {
    const root = initRepoAt(join(tempDir(t, "test-local-root-"), "repo "));
    write(root, "src/a.ts", "export const a = 1;\n");
    commitAll(root, "initial");
    assert.equal(gitRoot(root), root);
    assert.deepEqual(collectChanges({ root }), []);
  },
);

await test("--since reports missing refs and unborn repositories clearly", (t) => {
  const root = initRepo(t);
  write(root, "src/a.ts", "export const a = 1;\n");
  commitAll(root, "initial");
  assert.throws(() => collectChanges({ root, since: "no-such-ref" }), /unknown --since ref/);

  const unborn = initRepo(t);
  write(unborn, "src/staged.ts", "export const staged = 1;\n");
  git(unborn, ["add", "src/staged.ts"]);
  write(unborn, "src/untracked.ts", "export const untracked = 1;\n");
  assert.deepEqual(statusByPath(collectChanges({ root: unborn })), {
    "src/staged.ts": "added",
    "src/untracked.ts": "added",
  });
  assert.throws(() => collectChanges({ root: unborn, since: "HEAD" }), /before the first commit/);
});

await test("bare, CI, selection flags, and --since invocations keep their meaning", () => {
  assert.deepEqual(parseInvocation([], {}), { mode: "local", since: null, args: [] });
  assert.deepEqual(parseInvocation(["--"], {}), { mode: "local", since: null, args: [] });
  assert.deepEqual(parseInvocation([], { CI: "true" }), {
    mode: "full",
    args: [],
    reason: "CI",
  });
  assert.deepEqual(parseInvocation(["--shard=1/6"], { CI: "true" }), {
    mode: "full",
    args: ["--shard=1/6"],
    reason: "CI",
  });
  assert.deepEqual(parseInvocation(["--since", "main"], { CI: "true" }), {
    mode: "full",
    args: [],
    reason: "CI",
  });
  assert.deepEqual(parseInvocation(["--since", "main", "--reuse-passed"], { CI: "true" }), {
    mode: "full",
    args: [],
    reason: "CI",
  });
  assert.deepEqual(parseInvocation(["src/a.test.ts"], {}), {
    mode: "full",
    args: ["src/a.test.ts"],
    reason: "explicit Vitest selection",
  });
  assert.deepEqual(parseInvocation(["--shard=2/6"], {}), {
    mode: "full",
    args: ["--shard=2/6"],
    reason: "explicit Vitest selection",
  });
  for (const flag of [
    "--changed",
    "--project=node",
    "--config=vitest.config.ts",
    "--root=/tmp",
    "--mode=staging",
    "--testNamePattern=contract",
    "--lastFailed",
    "--sinceLastRun",
    "--tagsFilter=fast",
    "--tags=fast",
    "--listTags",
    "--help",
    "--version",
    "--watch",
    "--ui",
    "--standalone",
    "--mergeReports",
    "--clearCache",
    "--definitelyUnknown",
    "--foo=bar",
  ]) {
    assert.equal(parseInvocation([flag], {}).mode, "full", flag);
  }
  assert.equal(parseInvocation(["-r", "/tmp"], {}).mode, "full");
  assert.equal(parseInvocation(["-t", "keyword"], {}).mode, "full");
  assert.equal(parseInvocation(["--tags", "fast"], {}).mode, "full");
  assert.deepEqual(parseInvocation(["--configLoader=runner"], {}), {
    mode: "local",
    since: null,
    args: ["--configLoader=runner"],
  });
  assert.deepEqual(parseInvocation(["--since", "origin/master"], {}), {
    mode: "local",
    since: "origin/master",
    args: [],
  });
  assert.deepEqual(parseInvocation(["--since=HEAD~2"], {}), {
    mode: "local",
    since: "HEAD~2",
    args: [],
  });
  for (const argv of [["--since"], ["--since="], ["--since", "one", "--since", "two"]]) {
    assert.throws(() => parseInvocation(argv, {}), UsageError, argv.join(" "));
  }
});

await test("help and unknown options dispatch without a local no-op", (t) => {
  const log = t.mock.method(console, "log");
  for (const argv of [["--help"], ["-h"], ["--version"], ["-v"], ["--definitelyUnknown"]]) {
    assert.equal(parseInvocation(argv, {}).mode, "full", argv.join(" "));
  }
  assert.equal(log.mock.calls.length, 0);
});

await test("ordinary Vitest options keep the affected selection and are forwarded", () => {
  assert.deepEqual(parseInvocation(["--reporter=verbose"], {}), {
    mode: "local",
    since: null,
    args: ["--reporter=verbose"],
  });
  assert.deepEqual(parseInvocation(["--maxWorkers=2"], {}), {
    mode: "local",
    since: null,
    args: ["--maxWorkers=2"],
  });
  assert.deepEqual(parseInvocation(["--coverage"], {}), {
    mode: "local",
    since: null,
    args: ["--coverage"],
  });
  assert.deepEqual(parseInvocation(["--since", "main", "--reporter=verbose"], {}), {
    mode: "local",
    since: "main",
    args: ["--reporter=verbose"],
  });
  const forwarded = ["--reporter=verbose", "--maxWorkers=2"];
  assert.deepEqual(vitestArgs({ mode: "related", paths: ["src/a.ts"] }, forwarded), [
    "related",
    "--run",
    "--configLoader",
    "runner",
    "--reporter=verbose",
    "--maxWorkers=2",
    "src/a.ts",
    "--passWithNoTests=false",
  ]);
  assert.deepEqual(
    vitestArgs({ mode: "files", paths: ["src/a test.ts", "-dash.test.ts"] }, forwarded),
    [
      "run",
      "--configLoader",
      "runner",
      "--reporter=verbose",
      "--maxWorkers=2",
      "src/a test.ts",
      "./-dash.test.ts",
    ],
  );
  assert.deepEqual(vitestArgs({ mode: "related", paths: ["src/a.ts"] }, ["--passWithNoTests"]), [
    "related",
    "--run",
    "--configLoader",
    "runner",
    "--passWithNoTests",
    "src/a.ts",
  ]);
  assert.deepEqual(
    vitestArgs({ mode: "related", paths: ["src/a.ts"] }, ["--configLoader", "esm"]),
    ["related", "--run", "--configLoader", "esm", "src/a.ts", "--passWithNoTests=false"],
  );
  assert.deepEqual(vitestArgs({ mode: "full", paths: [] }, ["--configLoader=runner"]), [
    "run",
    "--configLoader=runner",
  ]);
});

await test("full runner args and direct test filters remain intact", () => {
  assert.deepEqual(vitestArgs({ mode: "full", paths: [] }), ["run", "--configLoader", "runner"]);
  assert.deepEqual(vitestArgs({ mode: "full", paths: [] }, ["--shard=1/6"]), [
    "run",
    "--configLoader",
    "runner",
    "--shard=1/6",
  ]);
  assert.throws(() => buildCommand("/repo", { mode: "files", paths: [] }), UsageError);
  assert.throws(() => buildCommand("/repo", { mode: "related", paths: [] }), UsageError);
});

await test("related graph walks and full runs use the gate; file filters stay direct", () => {
  const repo = "/repo";
  const files = buildCommand(repo, { mode: "files", paths: ["src/a.test.ts"] });
  assert.deepEqual(files, {
    command: process.execPath,
    args: [
      join(repo, "node_modules", "vitest", "vitest.mjs"),
      "run",
      "--configLoader",
      "runner",
      "src/a.test.ts",
    ],
  });

  const related = buildCommand(repo, { mode: "related", paths: ["src/a.ts"] });
  assert.deepEqual(related, {
    command: process.execPath,
    args: [
      join(repo, "scripts", "heavy-run-gate.mjs"),
      "--",
      process.execPath,
      join(repo, "node_modules", "vitest", "vitest.mjs"),
      "related",
      "--run",
      "--configLoader",
      "runner",
      "src/a.ts",
      "--passWithNoTests=false",
    ],
  });

  const full = buildCommand(repo, { mode: "full" }, ["--shard=1/6"]);
  assert.deepEqual(full.args, [
    join(repo, "scripts", "heavy-run-gate.mjs"),
    "--",
    process.execPath,
    join(repo, "node_modules", "vitest", "vitest.mjs"),
    "run",
    "--configLoader",
    "runner",
    "--shard=1/6",
  ]);
});

await test("child exit codes and signals are forwarded", async () => {
  assert.equal(await runCommand(process.execPath, ["-e", "process.exit(7)"]), 7);
  if (process.platform !== "win32") {
    assert.equal(
      await runCommand(process.execPath, ["-e", 'process.kill(process.pid, "SIGTERM")']),
      143,
    );
  }
});

await test("CLI exits silently clean and reports unknown --since refs", async (t) => {
  const root = initRepo(t);
  write(root, "src/a.ts", "export const a = 1;\n");
  commitAll(root, "initial");

  const clean = await runCli([], root);
  assert.equal(clean.code, 0);
  assert.match(clean.stdout, /No local changes; no tests to run/);

  const missing = await runCli(["--since", "no-such-ref"], root);
  assert.equal(missing.code, 2);
  assert.match(missing.stderr, /unknown --since ref/);
});

await test("explicit selection dispatches on a clean tree", async (t) => {
  const root = initRepo(t);
  write(root, "src/a.ts", "export const a = 1;\n");
  commitAll(root, "initial");
  write(
    root,
    "scripts/heavy-run-gate.mjs",
    'import fs from "node:fs"; fs.writeFileSync(process.env.RECORD, JSON.stringify(process.argv.slice(2))); process.exit(0);\n',
  );
  const record = join(root, "record.json");
  const result = await runCli(["-t", "keyword"], root, { RECORD: record });
  assert.equal(result.code, 0);
  assert.doesNotMatch(result.stdout, /No local changes/);
  assert.deepEqual(JSON.parse(fs.readFileSync(record, "utf8")), [
    "--",
    process.execPath,
    join(root, "node_modules/vitest/vitest.mjs"),
    "run",
    "--configLoader",
    "runner",
    "-t",
    "keyword",
  ]);
});

await test("full runner exit status is propagated", async (t) => {
  const root = initRepo(t);
  write(root, "src/a.ts", "export const a = 1;\n");
  commitAll(root, "initial");
  write(root, "scripts/heavy-run-gate.mjs", "process.exit(3);\n");
  assert.equal((await runCli(["--help"], root)).code, 3);
});

await test("CLI forwards ordinary options to a gated related run on changed paths", async (t) => {
  const root = initRepo(t);
  write(root, "src/a.ts", "export const a = 1;\n");
  write(root, ".gitignore", "node_modules/\nrecord.json\nscripts/\n");
  commitAll(root, "initial");
  write(root, "src/a.ts", "export const a = 2;\n");
  write(
    root,
    "node_modules/vitest/vitest.mjs",
    'import fs from "node:fs"; fs.writeFileSync(process.env.RECORD, "vitest"); process.exit(0);\n',
  );
  write(
    root,
    "scripts/heavy-run-gate.mjs",
    'import fs from "node:fs"; fs.writeFileSync(process.env.RECORD, JSON.stringify(process.argv.slice(2))); process.exit(0);\n',
  );
  const record = join(root, "record.json");
  const result = await runCli(["--reporter=verbose", "--maxWorkers=2"], root, { RECORD: record });
  assert.equal(result.code, 0);
  assert.match(result.stdout, /related to 1 changed file/);
  assert.deepEqual(JSON.parse(fs.readFileSync(record, "utf8")), [
    "--",
    process.execPath,
    join(root, "node_modules/vitest/vitest.mjs"),
    "related",
    "--run",
    "--configLoader",
    "runner",
    "--reporter=verbose",
    "--maxWorkers=2",
    "src/a.ts",
    "--passWithNoTests=false",
  ]);
});

await test("Finalize can reuse only a stable passing branch run in this worktree", async (t) => {
  const root = initRepo(t);
  const record = join(root, "runs.log");
  const env = { RECORD: record, FNM_MULTISHELL_PATH: join(root, "first.link") };
  write(root, ".gitignore", "node_modules/\n*.log\n.env\n*.link\n");
  write(root, "scripts/heavy-run-gate.mjs", 'import "../node_modules/vitest/vitest.mjs";\n');
  write(root, "src/a.test.ts", "// initial\n");
  write(
    root,
    "node_modules/vitest/vitest.mjs",
    `
    import fs from "node:fs";
    fs.appendFileSync(process.env.RECORD, "ran\\n");
    if (fs.existsSync("fail.log")) process.exit(1);
    if (fs.existsSync("edit.log")) fs.appendFileSync("src/a.test.ts", "// edited\\n");
  `,
  );
  const installation = join(root, "node_modules");
  fs.symlinkSync(installation, env.FNM_MULTISHELL_PATH, "junction");
  fs.symlinkSync(installation, join(root, "second.link"), "junction");
  commitAll(root, "base");
  git(root, ["tag", "base"]);
  const args = ["--since", "base"];
  const reuse = [...args, "--reuse-passed"];
  const ran = async (options = reuse, extra = {}) => {
    const result = await runCli(options, root, { ...env, ...extra });
    assert.equal(result.code, 0, result.stderr);
    assert.doesNotMatch(result.stdout, /Reusing/);
  };
  write(root, "src/a.test.ts", "// changed\n");
  write(root, ".git/poracode-test-v1", "invalid previous result");
  await ran();
  commitAll(root, "commit without a source change");
  env.FNM_MULTISHELL_PATH = join(root, "second.link");
  env.CODEX_TOOL_CALL_ID = "next-call";
  const hit = await runCli(reuse, root, env);
  assert.equal(hit.code, 0, hit.stderr);
  assert.match(hit.stdout, /Reusing/);
  assert.equal(fs.readFileSync(record, "utf8"), "ran\n");
  fs.appendFileSync(join(root, "node_modules/vitest/vitest.mjs"), "// new runner\n");
  await ran();
  fs.mkdirSync(join(root, "node_modules/.bun"));
  await ran();
  await ran(reuse, { TEST_INPUT: "other" });
  write(root, ".env", "MODE=changed\n");
  await ran(reuse, { TEST_INPUT: "other" });
  write(root, "src/a.test.ts", "// updated\n");
  await ran();
  write(root, "src/new.test.ts", "// untracked\n");
  await ran();
  write(root, "src/new.test.ts", "// changed untracked\n");
  await ran();
  write(root, "fail.log");
  assert.equal((await runCli(args, root, env)).code, 1);
  fs.unlinkSync(join(root, "fail.log"));
  await ran();
  write(root, "edit.log");
  await ran(args);
  fs.unlinkSync(join(root, "edit.log"));
  write(root, "src/a.test.ts", "// updated\n");
  await ran([...args, "--maxWorkers=3"]);
  const maxWorkersHit = await runCli([...reuse, "--maxWorkers=2"], root, env);
  assert.equal(maxWorkersHit.code, 0, maxWorkersHit.stderr);
  assert.match(maxWorkersHit.stdout, /Reusing/);
  const plainReuseHit = await runCli(reuse, root, env);
  assert.equal(plainReuseHit.code, 0, plainReuseHit.stderr);
  assert.match(plainReuseHit.stdout, /Reusing/);
  await ran([...reuse, "--bail=1"]);
  await ran([...reuse, "--maxWorkers="]);
  await ran(args);
  assert.equal(fs.readFileSync(record, "utf8").trim().split("\n").length, 15);
});

await test("local plans run Node tests and Vitest plans with argument arrays", async (t) => {
  const root = initRepo(t);
  write(
    root,
    "node tests/pass file.test.mjs",
    [
      'import assert from "node:assert/strict";',
      'import fs from "node:fs";',
      'import test from "node:test";',
      'test("passes", () => {',
      '  fs.appendFileSync(process.env.RECORD, "node\\n");',
      "  assert.equal(1, 1);",
      "});",
      "",
    ].join("\n"),
  );
  write(
    root,
    "node tests/second.test.mjs",
    [
      'import fs from "node:fs";',
      'import test from "node:test";',
      'test("second", () => fs.appendFileSync(process.env.RECORD, "node2\\n"));',
      "",
    ].join("\n"),
  );
  write(
    root,
    "node_modules/vitest/vitest.mjs",
    'import fs from "node:fs"; fs.appendFileSync(process.env.RECORD, "vitest " + JSON.stringify(process.argv.slice(2)) + "\\n"); process.exit(0);\n',
  );
  const record = join(root, "record.log");
  const previous = process.env.RECORD;
  process.env.RECORD = record;
  const log = t.mock.method(console, "log");
  try {
    const code = await runLocalPlan(
      root,
      {
        mode: "files",
        paths: ["src/a.test.ts"],
        nodeTests: ["node tests/pass file.test.mjs", "node tests/second.test.mjs"],
        separateCommands: ["bun run test:browser"],
      },
      ["--reporter=verbose"],
      { hadChanges: true },
    );
    assert.equal(code, 0);
  } finally {
    if (previous === undefined) delete process.env.RECORD;
    else process.env.RECORD = previous;
  }
  const lines = fs.readFileSync(record, "utf8").trim().split("\n");
  assert.deepEqual(lines.slice(0, 2).sort(), ["node", "node2"]);
  assert.match(
    lines[2],
    /^vitest \["run","--configLoader","runner","--reporter=verbose","src\/a\.test\.ts"\]$/,
  );
  const output = log.mock.calls.map((call) => call.arguments.join(" ")).join("\n");
  assert.match(output, /Running 2 Node test file/);
  assert.match(output, /Not run \(separate suite\): bun run test:browser/);
  assert.match(output, /1 separate suite command\(s\) were not run/);
  assert.match(output, /changed test file/);
});

await test("none plans with Node tests report the Node run, not no tests", async (t) => {
  const root = initRepo(t);
  write(root, "pass.test.mjs", 'import test from "node:test"; test("passes", () => {});\n');
  const log = t.mock.method(console, "log");
  const code = await runLocalPlan(
    root,
    {
      mode: "none",
      paths: [],
      reason: "scripts only",
      nodeTests: ["pass.test.mjs"],
      separateCommands: ["bun run test:browser"],
    },
    [],
    { hadChanges: true },
  );
  assert.equal(code, 0);
  const output = log.mock.calls.map((call) => call.arguments.join(" ")).join("\n");
  assert.match(output, /Running 1 Node test file/);
  assert.match(output, /No affected Vitest unit tests; Node tests passed/);
  assert.match(output, /Not run \(separate suite\): bun run test:browser/);
  assert.match(output, /1 separate suite command\(s\) were not run/);
  assert.doesNotMatch(output, /No local changes|no tests to run/);
});

await test("TUI filters and the full TUI fallback run", async (t) => {
  const root = initRepo(t);
  write(
    root,
    "tui/foo.test.ts",
    'import { expect, test } from "bun:test"; test("tui", () => expect(1).toBe(1));\n',
  );
  write(root, "package.json", JSON.stringify({ scripts: { "tui:test": "bun test ./tui" } }));
  const log = t.mock.method(console, "log");

  assert.equal(
    await runLocalPlan(root, { mode: "none", tuiTests: ["tui/foo.test.ts"] }, [], {
      hadChanges: true,
    }),
    0,
  );
  const filteredCalls = log.mock.calls.length;
  assert.equal(
    await runLocalPlan(
      root,
      { mode: "none", tuiTests: [], separateCommands: ["bun run tui:test"] },
      [],
      { hadChanges: true },
    ),
    0,
  );
  const output = log.mock.calls.map((call) => call.arguments.join(" ")).join("\n");
  assert.match(output, /Running 1 TUI test file/);
  assert.match(output, /Running the full TUI suite/);
  assert.match(output, /No affected Vitest unit tests; TUI tests passed/);
  const fullOutput = log.mock.calls
    .slice(filteredCalls)
    .map((call) => call.arguments.join(" "))
    .join("\n");
  assert.doesNotMatch(fullOutput, /Not run \(separate suite\)/);
  await assert.rejects(
    runLocalPlan(root, { mode: "none", tuiTests: "tui/foo.test.ts" }),
    /invalid tuiTests/,
  );
});

await test("Node test failures propagate from local plans", async (t) => {
  const root = initRepo(t);
  write(
    root,
    "fail.test.mjs",
    'import assert from "node:assert/strict"; import test from "node:test"; test("fails", () => assert.fail("boom"));\n',
  );
  const log = t.mock.method(console, "log");
  assert.equal(
    await runLocalPlan(root, { mode: "none", nodeTests: ["fail.test.mjs"] }, [], {
      hadChanges: true,
    }),
    1,
  );
  const output = log.mock.calls.map((call) => call.arguments.join(" ")).join("\n");
  assert.match(output, /No affected Vitest unit tests; Node tests failed/);
  assert.doesNotMatch(output, /No affected unit tests/);
  await assert.rejects(
    runLocalPlan(root, { mode: "none", nodeTests: "pass.test.mjs" }),
    /invalid nodeTests/,
  );
});

await test("package scripts keep test local, test:all exact, and verify on test:all", () => {
  const packagePath = fileURLToPath(new URL("../package.json", import.meta.url));
  if (!fs.existsSync(packagePath)) return; // scratch checkout
  const scripts = JSON.parse(fs.readFileSync(packagePath, "utf8")).scripts;
  assert.equal(scripts.test, "node scripts/test-local.mjs");
  assert.equal(
    scripts["test:all"],
    "node scripts/heavy-run-gate.mjs -- node ./node_modules/vitest/vitest.mjs run --configLoader runner",
  );
  assert.equal(
    scripts["verify:pr"],
    "bun run test:browser && bun run verify:foundation --affected",
  );
  assert.equal(scripts["verify:foundation"], "node scripts/native-foundation.mjs");
  assert.equal(
    scripts.verify,
    "bun run checks --force && bun run prepare:hostd && bun run test:all && bun run verify:pr",
  );
});

function runCli(args, cwd, extraEnv = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [launcher, ...args], {
      cwd,
      env: { ...process.env, CI: "", ...extraEnv },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}
