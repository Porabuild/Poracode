import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { createServer } from "node:net";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { test } from "node:test";
import { hostdScriptInputs } from "../../../../scripts/lib/native-helper-prepare.mjs";
import { startSmokeRenderer, waitForSmokeRenderer } from "./smoke-runtime-processes.mjs";
import { stopOwnedProcess } from "./smoke-owned-process.mjs";
import {
  buildSmokeRuntime,
  rendererViteBuildOptions,
  resolveSmokeCargoTargetDir,
  smokeRuntimeDependencyRoots,
} from "./smoke-runtime-build.mjs";
import {
  SOURCE_PATHS,
  prepareSmokeRuntime,
  removeSmokeRuntime,
  smokeElectronLaunch,
  smokeRuntimeEnvironment,
  sourceFiles,
  validateSmokeNativeDependencies,
  verifyReusableSmokeRuntime,
  verifySmokeRuntime,
} from "./poracode-smoke-runtime.mjs";

const execute = promisify(execFile);

void test("production renderer mode builds minified PROD assets and the app env drops Vitest", () => {
  const production = rendererViteBuildOptions({ appRoot: "/session/runtime", rendererProd: true });
  assert.equal(production.mode, "production");
  assert.equal(production.define["import.meta.env.DEV"], "false");
  assert.equal(production.define["import.meta.env.PROD"], "true");
  assert.equal(production.build.minify, true);

  const development = rendererViteBuildOptions({
    appRoot: "/session/runtime",
    rendererProd: false,
  });
  assert.equal(development.mode, "development");
  assert.equal(development.define["import.meta.env.DEV"], "true");
  assert.equal(development.define["import.meta.env.PROD"], "false");
  assert.equal(development.build.minify, false);

  const env = smokeRuntimeEnvironment({
    PATH: "/bin",
    VITEST: "true",
    VITEST_WORKER_ID: "3",
    VITEST_POOL_ID: "2",
    PORACODE_BASE_DIR: "/session/data",
  });
  assert.equal(env.PATH, "/bin");
  assert.equal(env.PORACODE_BASE_DIR, "/session/data");
  for (const key of ["VITEST", "VITEST_WORKER_ID", "VITEST_POOL_ID"])
    assert.equal(env[key], undefined, `${key} must not reach a managed app`);
});

void test("the frozen renderer serves pinned assets without checkout tooling or dependencies", async () => {
  const root = await mkdtemp(join(tmpdir(), "poracode-frozen-renderer-"));
  let child;
  try {
    const script = join(
      root,
      ".agents/skills/interactive-testing/scripts/serve-smoke-renderer.mjs",
    );
    await mkdir(join(root, ".agents/skills/interactive-testing/scripts"), { recursive: true });
    await mkdir(join(root, "dist/renderer"), { recursive: true });
    await cp(fileURLToPath(new URL("./serve-smoke-renderer.mjs", import.meta.url)), script);
    await cp(
      fileURLToPath(new URL("./smoke-runtime-files.mjs", import.meta.url)),
      join(root, ".agents/skills/interactive-testing/scripts/smoke-runtime-files.mjs"),
    );
    await cp(
      fileURLToPath(new URL("./smoke-runner-cli.mjs", import.meta.url)),
      join(root, ".agents/skills/interactive-testing/scripts/smoke-runner-cli.mjs"),
    );
    await writeFile(join(root, "dist/renderer/index.html"), "<html>frozen-A</html>");
    const reservation = createServer();
    await new Promise((done) => reservation.listen(0, "127.0.0.1", done));
    const port = reservation.address().port;
    await new Promise((done, reject) =>
      reservation.close((error) => (error ? reject(error) : done())),
    );
    child = startSmokeRenderer({
      repoRoot: join(root, "removed-checkout"),
      runtime: { appRoot: root, renderer: "frozen-development-build" },
      env: process.env,
      port,
    });
    const url = `http://127.0.0.1:${port}`;
    await waitForSmokeRenderer(child, url, 15_000);
    assert.equal(await (await fetch(url)).text(), "<html>frozen-A</html>");
  } finally {
    await stopOwnedProcess(child);
    await rm(root, { recursive: true, force: true });
  }
});

void test("a lazy supervisor restart keeps session A's compiled revision after checkout rebuild and session B teardown", async () => {
  const temporary = await mkdtemp(join(tmpdir(), "poracode-runtime-isolation-"));
  const repoRoot = join(temporary, "checkout");
  const rootA = join(temporary, "session-a");
  const rootB = join(temporary, "session-b");
  try {
    await mkdir(join(repoRoot, "dist", "main"), { recursive: true });
    await mkdir(join(repoRoot, "src"), { recursive: true });
    await writeFile(
      join(repoRoot, "package.json"),
      JSON.stringify({ name: "fixture", version: "1.0.0", type: "module" }),
    );
    await execute("git", ["init", "-q"], { cwd: repoRoot });
    await execute("git", ["add", "package.json"], { cwd: repoRoot });
    await execute(
      "git",
      [
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        "commit",
        "-qm",
        "fixture",
      ],
      { cwd: repoRoot },
    );
    const entry = join(repoRoot, "dist", "main", "backendHost.cjs");
    const writeRevision = (revision) =>
      Promise.all([
        writeFile(entry, `process.stdout.write(${JSON.stringify(revision)});`),
        writeFile(join(repoRoot, "src", "revision.ts"), revision),
      ]);
    const build = async ({ appRoot }) => {
      await cp(join(repoRoot, "dist"), join(appRoot, "dist"), { recursive: true });
      return { dependencies: [] };
    };
    await writeRevision("A");
    await mkdir(join(repoRoot, "native"), { recursive: true });
    await writeFile(join(repoRoot, "native", "Cargo.toml"), "[workspace]\n");
    for (const directory of ["execd", "pty-job-owner", "server-service-launcher"]) {
      await mkdir(join(repoRoot, "native", directory), { recursive: true });
      await writeFile(join(repoRoot, "native", directory, "main.rs"), directory);
    }
    const a = await prepareSmokeRuntime({ repoRoot, root: rootA, build });
    assert.equal(await readFile(join(a.appRoot, "native", "Cargo.toml"), "utf8"), "[workspace]\n");
    for (const directory of ["execd", "pty-job-owner", "server-service-launcher"]) {
      assert.equal(
        await readFile(join(a.appRoot, "native", directory, "main.rs"), "utf8"),
        directory,
      );
    }
    await verifyReusableSmokeRuntime(a, { root: rootA, repoRoot });
    await writeFile(join(repoRoot, "src", "revision.test.ts"), "tests are not part of a session");
    await verifyReusableSmokeRuntime(a, { root: rootA, repoRoot });
    await assert.rejects(
      verifyReusableSmokeRuntime(a, { root: rootA, repoRoot, rendererViteHMR: true }),
      /renderer mode differs/,
    );
    const startBackend = async (runtime) =>
      (await execute(process.execPath, [join(runtime.mainBundleDir, "backendHost.cjs")])).stdout;
    assert.equal(await startBackend(a), "A");
    await writeRevision("B");
    await assert.rejects(
      verifyReusableSmokeRuntime(a, { root: rootA, repoRoot }),
      /Checkout source changed/,
    );
    const b = await prepareSmokeRuntime({ repoRoot, root: rootB, build });
    await writeFile(join(repoRoot, "native", "pty-job-owner", "main.rs"), "changed");
    await assert.rejects(
      verifyReusableSmokeRuntime(b, { root: rootB, repoRoot }),
      /Checkout source changed/,
    );
    assert.equal(await startBackend(b), "B");
    assert.equal(
      await startBackend(a),
      "A",
      "session A must not load a checkout replacement on restart",
    );
    await removeSmokeRuntime(b, rootB);
    assert.equal(await startBackend(a), "A");
    await verifySmokeRuntime(a, rootA);
    await assert.rejects(removeSmokeRuntime(a, rootB), /outside its owning session/);
    await assert.rejects(
      removeSmokeRuntime({ ...a, ownerToken: "another-owner" }, rootA),
      /owned by another session/,
    );
    await writeFile(join(a.mainBundleDir, "backendHost.cjs"), "changed");
    await assert.rejects(verifySmokeRuntime(a, rootA), /artifacts changed/);
    assert.match(await readFile(entry, "utf8"), /B/);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});

void test("a failed build preserves its source, partial artifacts and original error", async () => {
  const temporary = await mkdtemp(join(tmpdir(), "poracode-runtime-failure-"));
  const repoRoot = join(temporary, "checkout");
  const root = join(temporary, "session");
  const originalCwd = process.cwd();
  try {
    await mkdir(repoRoot);
    await writeFile(join(repoRoot, "package.json"), '{"name":"fixture"}');
    await execute("git", ["init", "-q"], { cwd: repoRoot });
    await execute("git", ["add", "package.json"], { cwd: repoRoot });
    await execute(
      "git",
      [
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        "commit",
        "-qm",
        "fixture",
      ],
      { cwd: repoRoot },
    );
    const failure = new Error("Required runtime build input is missing");
    await assert.rejects(
      prepareSmokeRuntime({
        repoRoot,
        root,
        build: async ({ appRoot }) => {
          process.chdir(appRoot);
          await writeFile(join(appRoot, "partial-build"), "diagnostic");
          throw failure;
        },
      }),
      (error) => error === failure,
    );
    assert.equal(await readFile(join(root, "runtime", "partial-build"), "utf8"), "diagnostic");
    assert.equal(
      await readFile(join(root, "runtime", "package.json"), "utf8"),
      '{"name":"fixture"}',
    );
  } finally {
    process.chdir(originalCwd);
    await rm(temporary, { recursive: true, force: true });
  }
});

void test("CLI resources precede declarations and generated-worker resources follow bundling", async () => {
  const temporary = await mkdtemp(join(tmpdir(), "poracode-resource-order-"));
  const repoRoot = join(temporary, "checkout");
  const appRoot = join(temporary, "runtime");
  const originalCwd = process.cwd();
  const previousGate = process.env.PORACODE_HEAVY_GATE_DISABLE;
  process.env.PORACODE_HEAVY_GATE_DISABLE = "1"; // Fixture work must not queue behind real builds.
  try {
    const bundler = join(repoRoot, "node_modules", "tsdown");
    await mkdir(bundler, { recursive: true });
    await mkdir(join(appRoot, "scripts"), { recursive: true });
    for (const root of [repoRoot, appRoot])
      await writeFile(join(root, "package.json"), '{"name":"fixture","type":"module"}');
    await writeFile(
      join(bundler, "package.json"),
      '{"name":"tsdown","type":"module","exports":"./index.mjs"}',
    );
    await writeFile(
      join(bundler, "index.mjs"),
      `
      import assert from "node:assert/strict";
      import fs from "node:fs/promises";
      import path from "node:path";
      export async function build({cwd,outDir}) {
        if(process.platform==="win32") {
          const steps=(await fs.readFile(path.join(cwd,"resources","prepared.log"),"utf8")).split("\\n");
          assert.ok(steps.includes("prepare-pty-job-owner.mjs"));
          assert.ok(steps.includes("prepare-service-launcher.mjs"));
          assert.ok(!steps.includes("prepare-wsl-helpers.mjs"));
        }
        await fs.mkdir(outDir,{recursive:true});
        await fs.writeFile(path.join(outDir,"mcpProbeWorker.mjs"),"built");
        await fs.writeFile(
          path.join(outDir,"main.cjs"),
          'require("node:fs");require("electron");require("lazy-native");',
        );
        await fs.writeFile(
          path.join(outDir,"host.ssh-runtime-manifest.json"),
          JSON.stringify({dependencies:["ssh-only"]}),
        );
        return {bundles:[{chunks:[],async [Symbol.asyncDispose](){}}]};
      }
    `,
    );
    for (const name of [
      "prepare-wsl-helpers.mjs",
      "prepare-git-helper.mjs",
      "prepare-hook.mjs",
      "prepare-usage-scanner.mjs",
      "prepare-mcp-relay.mjs",
      "prepare-chrome-native-host.mjs",
      "prepare-execd.mjs",
      "prepare-credstore.mjs",
      "prepare-hostdb-writer.mjs",
      "prepare-hostd.mjs",
      "prepare-agent-plugins.mjs",
      "prepare-computer-use-helper.mjs",
      "prepare-pty-job-owner.mjs",
      "prepare-service-launcher.mjs",
    ])
      await writeFile(
        join(appRoot, "scripts", name),
        `
        import fs from "node:fs";
        import path from "node:path";
        if(${JSON.stringify(name)}==="prepare-wsl-helpers.mjs")
          fs.readFileSync(path.join(process.cwd(),"dist","main","mcpProbeWorker.mjs"));
        if(${JSON.stringify(name)}==="prepare-git-helper.mjs") {
          const helper=path.join(process.cwd(),"resources","wsl-helpers","git-helper","darwin-universal","poracode-git-helper");
          fs.mkdirSync(path.dirname(helper),{recursive:true});
          fs.writeFileSync(helper,"staged");
        }
        if(${JSON.stringify(name)}==="prepare-hostd.mjs") {
          fs.writeFileSync(
            path.join(process.cwd(),"resources","hostd-env.json"),
            JSON.stringify({
              targetDir: process.env.CARGO_TARGET_DIR,
              buildDir: process.env.CARGO_BUILD_BUILD_DIR,
              profile: process.env.PORACODE_NATIVE_CARGO_PROFILE,
              skipClean: process.env.PORACODE_NATIVE_SKIP_CLEAN,
              seedRoot: process.env.PORACODE_NATIVE_SEED_ROOT,
            }),
          );
        }
        // Helpers run beside the bundler, so each script appends its own line.
        const file=path.join(process.cwd(),"resources","prepared.log");
        fs.mkdirSync(path.dirname(file),{recursive:true});
        fs.appendFileSync(file,${JSON.stringify(`${name}\n`)});
      `,
      );
    const result = await buildSmokeRuntime({
      repoRoot,
      appRoot,
      rendererViteHMR: true,
      optimizedHelpers: false,
    });
    assert.deepEqual(result.dependencies, ["electron", "lazy-native", "ssh-only"]);
    const prepared = (await readFile(join(appRoot, "resources", "prepared.log"), "utf8")).split(
      "\n",
    );
    for (const name of [
      "prepare-wsl-helpers.mjs",
      "prepare-git-helper.mjs",
      "prepare-hook.mjs",
      "prepare-usage-scanner.mjs",
      "prepare-mcp-relay.mjs",
      "prepare-chrome-native-host.mjs",
      "prepare-execd.mjs",
      "prepare-credstore.mjs",
      "prepare-hostdb-writer.mjs",
      "prepare-hostd.mjs",
      "prepare-agent-plugins.mjs",
      "prepare-computer-use-helper.mjs",
    ])
      assert.ok(prepared.includes(name), `${name} must be staged for a managed session`);
    assert.equal(
      await readFile(
        join(
          appRoot,
          "resources",
          "wsl-helpers",
          "git-helper",
          "darwin-universal",
          "poracode-git-helper",
        ),
        "utf8",
      ),
      "staged",
      "the Git helper must land in the managed app's wsl-helpers resources",
    );
    const hostdEnv = JSON.parse(
      await readFile(join(appRoot, "resources", "hostd-env.json"), "utf8"),
    );
    assert.equal(
      hostdEnv.targetDir.startsWith(appRoot),
      false,
      "smoke builds must reuse a persistent Cargo target directory outside appRoot",
    );
    assert.equal(
      hostdEnv.buildDir,
      join(repoRoot, "native", "target", "smoke"),
      "smoke builds must not share Cargo intermediates with another worktree or checkout build",
    );
    assert.equal(resolveSmokeCargoTargetDir(repoRoot, {}), hostdEnv.buildDir);
    assert.equal(hostdEnv.profile, "ci-release");
    assert.equal(hostdEnv.skipClean, "1");
    assert.equal(hostdEnv.seedRoot, join(repoRoot, "native"));
    assert.equal(
      resolveSmokeCargoTargetDir(repoRoot, { CARGO_TARGET_DIR: join(temporary, "shared-target") }),
      join(temporary, "shared-target"),
    );
  } finally {
    process.chdir(originalCwd);
    if (previousGate === undefined) delete process.env.PORACODE_HEAVY_GATE_DISABLE;
    else process.env.PORACODE_HEAVY_GATE_DISABLE = previousGate;
    await rm(temporary, { recursive: true, force: true });
  }
});

void test("a bundling failure is reported only after running helpers have stopped", async () => {
  const temporary = await mkdtemp(join(tmpdir(), "poracode-bundle-failure-"));
  const repoRoot = join(temporary, "checkout");
  const appRoot = join(temporary, "runtime");
  const originalCwd = process.cwd();
  const previousGate = process.env.PORACODE_HEAVY_GATE_DISABLE;
  process.env.PORACODE_HEAVY_GATE_DISABLE = "1";
  try {
    const bundler = join(repoRoot, "node_modules", "tsdown");
    await mkdir(bundler, { recursive: true });
    await mkdir(join(appRoot, "scripts"), { recursive: true });
    for (const root of [repoRoot, appRoot])
      await writeFile(join(root, "package.json"), '{"name":"fixture","type":"module"}');
    await writeFile(
      join(bundler, "package.json"),
      '{"name":"tsdown","type":"module","exports":"./index.mjs"}',
    );
    await writeFile(
      join(bundler, "index.mjs"),
      'export async function build() { throw new Error("bundle error"); }',
    );
    const started = join(appRoot, "helper-started");
    const finished = join(appRoot, "helper-finished");
    for (const name of [
      "prepare-pty-job-owner.mjs",
      "prepare-service-launcher.mjs",
      "prepare-execd.mjs",
    ])
      await writeFile(join(appRoot, "scripts", name), "");
    await writeFile(
      join(appRoot, "scripts", "prepare-git-helper.mjs"),
      `
      import fs from "node:fs";
      fs.writeFileSync(${JSON.stringify(started)}, "");
      setTimeout(() => {
        fs.writeFileSync(${JSON.stringify(finished)}, "");
        process.exit(1);
      }, 500);
    `,
    );
    await assert.rejects(
      buildSmokeRuntime({ repoRoot, appRoot, rendererViteHMR: true, optimizedHelpers: false }),
      /bundle error/,
    );
    await readFile(started);
    await readFile(finished);
  } finally {
    process.chdir(originalCwd);
    if (previousGate === undefined) delete process.env.PORACODE_HEAVY_GATE_DISABLE;
    else process.env.PORACODE_HEAVY_GATE_DISABLE = previousGate;
    await rm(temporary, { recursive: true, force: true });
  }
});

void test("managed launch retains a failed build without starting Electron", async () => {
  const temporary = await mkdtemp(join(tmpdir(), "poracode-managed-build-failure-"));
  const root = join(temporary, "session");
  try {
    await mkdir(join(root, "project", ".git"), { recursive: true });
    await mkdir(join(root, "data"), { recursive: true });
    await writeFile(join(root, "data", "state.sqlite"), "unused fixture");
    const preload = join(temporary, "preload.mjs");
    await writeFile(
      preload,
      `
      import ${JSON.stringify(new URL("./smoke-desktop-state.fixture.mjs", import.meta.url).href)};
      import cp from "node:child_process";
      import fs from "node:fs";
      import path from "node:path";
      import {syncBuiltinESMExports} from "node:module";
      const spawn=cp.spawn;
      cp.spawn=function(command,args,options) {
        if(args?.[0]?.endsWith("prepare-smoke-runtime.mjs")) {
          const directory=path.join(args[2],"runtime");
          fs.mkdirSync(directory);
          fs.writeFileSync(path.join(directory,".smoke-owner"),args[3]);
          fs.writeFileSync(path.join(directory,"partial-build"),"retained");
          return spawn(command,["-e","process.exit(1)"],options);
        }
        return spawn(command,args,options);
      };
      syncBuiltinESMExports();
    `,
    );
    await assert.rejects(
      execute(
        process.execPath,
        [
          "--import",
          pathToFileURL(preload).href,
          fileURLToPath(new URL("./run-poracode-smoke.mjs", import.meta.url)),
          "--launch-only",
          "--new",
          "--mode",
          "mock",
          "--reuse-fixture",
          "--root",
          root,
        ],
        { env: { ...process.env, NODE_OPTIONS: "" }, timeout: 10_000 },
      ),
      (error) => error.code === 1 && /Isolated runtime preparation failed/.test(error.stderr),
    );
    assert.equal(await readFile(join(root, "runtime", "partial-build"), "utf8"), "retained");
    const session = JSON.parse(await readFile(join(root, "session.json"), "utf8"));
    assert.equal(session.state, "failed");
    assert.equal(session.appPid, null);
    assert.equal(session.rendererPid, null);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});

void test("launch adds an explicit loopback main inspector only when requested", async () => {
  const appRoot = await mkdtemp(join(tmpdir(), "poracode-launch-inspect-"));
  try {
    await writeFile(join(appRoot, "package.json"), '{"type":"module"}');
    const electronRoot = join(appRoot, "node_modules", "electron");
    await mkdir(join(electronRoot, "dist"), { recursive: true });
    await writeFile(join(electronRoot, "package.json"), '{"name":"electron","version":"1.0.0"}');
    await writeFile(join(electronRoot, "path.txt"), "electron");
    await writeFile(join(electronRoot, "dist", "electron"), "#!/bin/sh\n");
    const userDataDir = join(appRoot, "profile");
    const plain = smokeElectronLaunch({ appRoot }, userDataDir, { PATH: process.env.PATH });
    assert.deepEqual(plain.args, [`--user-data-dir=${userDataDir}`, appRoot]);
    assert.equal(plain.options.env.PORACODE_CDP_USER_DATA_DIR, userDataDir);
    const hostRoot = join(appRoot, "data");
    for (const unsafe of [hostRoot, join(hostRoot, "userData")]) {
      assert.throws(
        () => smokeElectronLaunch({ appRoot }, unsafe, { PORACODE_BASE_DIR: hostRoot }),
        /userData must be outside the host data root/,
      );
    }
    const separate = smokeElectronLaunch({ appRoot }, userDataDir, {
      PORACODE_BASE_DIR: hostRoot,
      PORACODE_CDP_USER_DATA_DIR: join(hostRoot, "userData"),
    });
    assert.equal(separate.options.env.PORACODE_CDP_USER_DATA_DIR, userDataDir);
    const inspected = smokeElectronLaunch({ appRoot }, userDataDir, {
      PATH: process.env.PATH,
      PORACODE_SMOKE_MAIN_INSPECT_PORT: "54123",
    });
    assert.deepEqual(inspected.args, [
      `--user-data-dir=${userDataDir}`,
      "--inspect=127.0.0.1:54123",
      appRoot,
    ]);
    // The opt-in variable is harness-only; it must not reach the app environment.
    assert.equal(inspected.options.env.PORACODE_SMOKE_MAIN_INSPECT_PORT, undefined);
    assert.throws(
      () =>
        smokeElectronLaunch({ appRoot }, userDataDir, {
          PATH: process.env.PATH,
          PORACODE_SMOKE_MAIN_INSPECT_PORT: "not-a-port",
        }),
      /must be a TCP port/,
    );
  } finally {
    await rm(appRoot, { recursive: true, force: true });
  }
});

void test(
  "repairs a missing Electron binary inside the copied graph and strips external runtime overrides",
  { skip: process.platform === "win32" },
  async () => {
    const { copyRuntimeDependencies } = await import("./smoke-runtime-files.mjs");
    const temporary = await mkdtemp(join(tmpdir(), "poracode-native-validation-"));
    const repoRoot = join(temporary, "checkout");
    const appRoot = join(temporary, "runtime");
    try {
      await mkdir(join(appRoot, "scripts"), { recursive: true });
      await writeFile(join(appRoot, "package.json"), '{"type":"module"}');
      await cp(
        fileURLToPath(new URL("../../../../scripts/ensure-native-deps.mjs", import.meta.url)),
        join(appRoot, "scripts", "ensure-native-deps.mjs"),
      );
      const packages = {
        electron:
          'module.exports=require("node:path").join(__dirname,"dist",require("node:fs").readFileSync(require("node:path").join(__dirname,"path.txt"),"utf8").trim());',
        "node-pty": "module.exports={};",
      };
      for (const [name, source] of Object.entries(packages)) {
        const directory = join(repoRoot, "node_modules", name);
        await mkdir(directory, { recursive: true });
        await writeFile(
          join(directory, "package.json"),
          JSON.stringify({ name, version: "1.0.0", main: "index.cjs" }),
        );
        await writeFile(join(directory, "index.cjs"), source);
      }
      const electronRoot = join(repoRoot, "node_modules", "electron");
      // The install fixture wraps the real Node executable; actual Electron/N-API
      // compatibility is separately exercised by the managed-app smoke.
      const executable = `#!/bin/sh\nexec '${process.execPath.replaceAll("'", "'\\''")}' "$@"\n`;
      await writeFile(
        join(electronRoot, "install.js"),
        `const fs=require("node:fs"),path=require("node:path");fs.mkdirSync(path.join(__dirname,"dist"),{recursive:true});fs.writeFileSync(path.join(__dirname,"dist","electron"),${JSON.stringify(executable)},{mode:0o755});fs.writeFileSync(path.join(__dirname,"path.txt"),"electron");`,
      );
      await copyRuntimeDependencies(repoRoot, appRoot, Object.keys(packages));
      await validateSmokeNativeDependencies(appRoot);
      const launch = smokeElectronLaunch({ appRoot }, join(temporary, "profile"), {
        PATH: process.env.PATH,
        PORACODE_COMPUTER_USE_HELPER_PATH: "/outside/helper",
        PORACODE_BETTER_SQLITE3_NATIVE_BINDING: "/outside/sqlite.node",
        PORACODE_EXAMPLE_PLUGIN_SOURCE: "/outside/plugin",
        ELECTRON_OVERRIDE_DIST_PATH: "/outside/electron",
        ELECTRON_SKIP_BINARY_DOWNLOAD: "1",
        ELECTRON_RUN_AS_NODE: "1",
        NODE_PATH: "/outside/modules",
        NODE_OPTIONS: "--require=/outside/hook.cjs",
      });
      assert.equal(launch.command.startsWith(`${await realpath(appRoot)}/`), true);
      assert.deepEqual(launch.options.env, {
        PATH: process.env.PATH,
        PORACODE_CDP_USER_DATA_DIR: join(temporary, "profile"),
      });
      await assert.rejects(readFile(join(electronRoot, "path.txt")), { code: "ENOENT" });
      assert.equal(
        await readFile(join(appRoot, "node_modules", "electron", "path.txt"), "utf8"),
        "electron",
      );
      assert.equal(
        (await readFile(join(appRoot, "node_modules", "electron", "dist", "electron"), "utf8"))
          .length > 0,
        true,
      );
    } finally {
      await rm(temporary, { recursive: true, force: true });
    }
  },
);

void test("copies dependency versions and native files so a checkout dependency update cannot alter lazy loads", async () => {
  const { copyRuntimeDependencies } = await import("./smoke-runtime-files.mjs");
  const temporary = await mkdtemp(join(tmpdir(), "poracode-native-isolation-"));
  const repoRoot = join(temporary, "checkout");
  const appRoot = join(temporary, "runtime");
  try {
    const nativeRoot = join(repoRoot, "node_modules", "fixture-native");
    await mkdir(nativeRoot, { recursive: true });
    await writeFile(join(repoRoot, "package.json"), "{}");
    await writeFile(
      join(nativeRoot, "package.json"),
      JSON.stringify({
        name: "fixture-native",
        version: "1.0.0",
        main: "index.cjs",
        optionalDependencies: { "not-installed-on-this-os": "1" },
      }),
    );
    await writeFile(
      join(nativeRoot, "index.cjs"),
      'module.exports=require("node:fs").readFileSync(require("node:path").join(__dirname,"native.bin"),"utf8");',
    );
    await writeFile(join(nativeRoot, "native.bin"), "native-A");
    // A createRequire-based lazy dependency appears only as a call in the bundle.
    await mkdir(join(appRoot, "dist", "main"), { recursive: true });
    await writeFile(
      join(appRoot, "dist", "main", "main.cjs"),
      'const load = () => require("fixture-native");',
    );
    const dependencies = (await smokeRuntimeDependencyRoots(appRoot)).filter(
      (name) => name !== "electron",
    );
    assert.deepEqual(dependencies, ["fixture-native"]);
    await copyRuntimeDependencies(repoRoot, appRoot, dependencies);
    await writeFile(join(nativeRoot, "native.bin"), "native-B");
    const result = await execute(
      process.execPath,
      ["-e", 'process.stdout.write(require("fixture-native"))'],
      { cwd: appRoot },
    );
    assert.equal(result.stdout, "native-A");
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});

void test("legacy sessions remain readable for explicit teardown and cannot claim isolated runtime verification", async () => {
  const { readDebugSession } = await import("./poracode-debug-session.mjs");
  const root = await mkdtemp(join(tmpdir(), "poracode-legacy-session-"));
  try {
    const path = join(root, "session.json");
    await writeFile(
      path,
      JSON.stringify({
        schemaVersion: 1,
        id: "legacy",
        token: "fixture",
        purpose: "debug",
        state: "ready",
        repoRoot: root,
        root,
        appUrl: "http://127.0.0.1:45678",
        cdpPort: 45679,
        devServerPort: 45678,
        ownerPid: process.pid,
        mode: "mock",
        startedAt: new Date().toISOString(),
      }),
    );
    const legacy = await readDebugSession(path);
    assert.equal(legacy.schemaVersion, 1);
    await assert.rejects(
      verifySmokeRuntime(legacy.runtime, root),
      /does not identify an isolated runtime/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

void test("integration artifacts default to the managed directory and respect explicit overrides", async () => {
  const { integrationOutputDirectory } = await import("./poracode-debug-session.mjs");
  const root = join(tmpdir(), "managed-smoke");
  const outDir = join(root, "artifacts");
  const session = { root, outDir };
  assert.equal(integrationOutputDirectory(session), outDir);
  const override = join(tmpdir(), "custom-report");
  assert.equal(integrationOutputDirectory(session, override), override);
  assert.notEqual(integrationOutputDirectory({ root, outDir: override }), override);
  assert.match(integrationOutputDirectory(null), /integration-\d+$/);
});

void test("SOURCE_PATHS covers every hostdScriptInputs entry", async () => {
  const repoRoot = fileURLToPath(new URL("../../../../", import.meta.url));
  const normalizedSourcePaths = SOURCE_PATHS.map((entry) =>
    entry.replaceAll("\\", "/").replace(/\/+$/u, ""),
  );
  const inputs = hostdScriptInputs(repoRoot);
  assert.ok(inputs.length > 0, "hostdScriptInputs must return at least one input");
  const staged = await sourceFiles(repoRoot);
  for (const inputPath of inputs) {
    const rel = relative(repoRoot, inputPath).split(sep).join("/");
    assert.ok(
      rel && !isAbsolute(rel) && rel !== ".." && !rel.startsWith("../"),
      `hostdScriptInputs entry must stay inside repoRoot: ${inputPath}`,
    );
    const covered = normalizedSourcePaths.some(
      (entry) => rel === entry || rel.startsWith(`${entry}/`),
    );
    assert.ok(
      covered,
      `hostdScriptInputs entry "${rel}" is not covered by SOURCE_PATHS in poracode-smoke-runtime.mjs`,
    );
    assert.ok(
      staged.has(rel),
      `hostdScriptInputs entry "${rel}" was not selected by sourceFiles() for smoke runtime staging`,
    );
  }
});

void test("the experimental smoke build includes the ignored Blood frontend and helpers", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "blood-snapshot-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await execute("git", ["init", "-q"], { cwd: root });
  const bundles = ["resources/blood-helpers", "resources/blood-frontend"];
  await writeFile(join(root, ".gitignore"), bundles.join("\n"));
  for (const dir of bundles) {
    await mkdir(join(root, dir), { recursive: true });
    await writeFile(join(root, dir, "manifest.json"), "{}");
  }
  const ordinary = await sourceFiles(root, {});
  const frontend = await sourceFiles(root, { PORACODE_FRONTEND: "blood" });
  assert.equal(frontend.has("resources/blood-frontend/manifest.json"), true);
  assert.equal(frontend.has("resources/blood-helpers/manifest.json"), false);
  for (const env of [
    { PORACODE_INCLUDE_BLOOD_HELPERS: "1" },
    { PORACODE_HELPER_BACKEND: "blood" },
    { PORACODE_CHANNEL: "nightly" },
  ]) {
    const experimental = await sourceFiles(root, env);
    for (const dir of bundles) {
      assert.equal(ordinary.has(dir + "/manifest.json"), false);
      assert.equal(experimental.has(dir + "/manifest.json"), true);
    }
  }
});
