import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep, toNamespacedPath } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { prepareServiceLauncher } from "./prepare-service-launcher.mjs";
import { readServiceLauncherArtifact } from "../src/shared/serverServiceLauncherArtifact.ts";

const scratch = resolve("tmp");
mkdirSync(scratch, { recursive: true });
const root = realpathSync.native(mkdtempSync(join(scratch, "service-launcher-native-")));
process.once("exit", () => {
  for (const directory of [root]) {
    const location = relative(realpathSync.native(scratch), realpathSync.native(directory));
    assert(
      location && location !== ".." && !location.startsWith(`..${sep}`) && !isAbsolute(location),
    );
    rmSync(directory, { recursive: true, force: true });
  }
});

function compilerArtifact(args) {
  return join(
    args[args.indexOf("--target-dir") + 1],
    args[args.indexOf("--target") + 1],
    "launcher",
    "poracode-service-launcher.exe",
  );
}

function fakeCompiler(command, args, options) {
  if (command !== "cargo") {
    assert.deepEqual(args, ["--version"]);
    return "poracode-service-launcher 1.0.0\n";
  }
  assert.equal(args[0], "rustc");
  assert.equal(args[args.indexOf("--package") + 1], "poracode-service-launcher");
  assert.equal(args[args.indexOf("--bin") + 1], "poracode-service-launcher");
  assert.equal(args[args.indexOf("--profile") + 1], "launcher");
  assert(args.includes("--locked"));
  assert(args.includes("warnings"));
  assert.equal(options.cwd, resolve("native"));
  assert.equal(options.windowsHide, true);
  const triple = args[args.indexOf("--target") + 1];
  const bytes = Buffer.alloc(512);
  bytes.writeUInt16LE(0x5a4d, 0);
  bytes.writeUInt32LE(64, 0x3c);
  bytes.writeUInt32LE(0x00004550, 64);
  bytes.writeUInt16LE(triple.startsWith("x86_64") ? 0x8664 : 0xaa64, 68);
  bytes.writeUInt16LE(240, 84);
  bytes.writeUInt16LE(0x20b, 88);
  bytes.writeUInt16LE(2, 156);
  const compiled = compilerArtifact(args);
  mkdirSync(dirname(compiled), { recursive: true });
  writeFileSync(compiled, bytes);
}

await test(
  "non-Windows builder refuses before invoking a compiler",
  { skip: process.platform === "win32" },
  () => {
    let invoked = false;
    assert.throws(
      () =>
        prepareServiceLauncher({
          outDir: root,
          run: () => {
            invoked = true;
          },
        }),
      /native Windows/,
    );
    assert.equal(invoked, false);
  },
);
if (process.platform === "win32") {
  let realBuildDirectory;
  const manifest = prepareServiceLauncher({
    outDir: join(root, "resources"),
    run: (command, args, options) => {
      if (command === "cargo") realBuildDirectory = args[args.indexOf("--target-dir") + 1];
      return execFileSync(command, args, options);
    },
  });
  assert.equal(existsSync(realBuildDirectory), false);
  const target = `win32-${process.arch}`,
    qualified = readServiceLauncherArtifact(join(root, "resources"), target);
  assert.equal(qualified.artifact.sha256, manifest.targets[target].sha256);
  await test("accepts a pre-workspace v1 manifest before staging Cargo output", () => {
    const outDir = join(root, "pre-workspace"),
      directory = join(outDir, target),
      filename = "service-launcher-v1.exe",
      bytes = readFileSync(qualified.path),
      digest = (value) => createHash("sha256").update(value).digest("hex");
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, filename), bytes);
    writeFileSync(
      join(outDir, "manifest.json"),
      JSON.stringify({
        formatVersion: 1,
        protocolVersion: 1,
        helperVersion: "1.0.0",
        sourceSha256: digest(readFileSync(resolve("native/server-service-launcher/main.rs"))),
        targets: {
          [target]: {
            relativePath: `${target}/${filename}`,
            bytes: bytes.length,
            sha256: digest(bytes),
          },
        },
      }),
    );
    const old = readServiceLauncherArtifact(outDir, target).manifest;
    let builds = 0;
    const next = prepareServiceLauncher({
      outDir,
      run: (command, args, options) => {
        if (command === "cargo") builds++;
        return fakeCompiler(command, args, options);
      },
    });
    assert.equal(builds, 1);
    assert.notEqual(next.sourceSha256, old.sourceSha256);
    assert.equal(next.formatVersion, 1);
    assert.equal(
      readServiceLauncherArtifact(outDir, target).artifact.sha256,
      next.targets[target].sha256,
    );
  });
  await test("cleans the temporary Cargo target after a compiler failure", () => {
    let targetDirectory;
    assert.throws(
      () =>
        prepareServiceLauncher({
          outDir: join(root, "cargo-failure"),
          run: (_command, args) => {
            targetDirectory = args[args.indexOf("--target-dir") + 1];
            throw new Error("original compiler failure");
          },
        }),
      /original compiler failure/,
    );
    assert.equal(existsSync(targetDirectory), false);
  });
  for (const failingRename of [1, 2]) {
    await test(`refuses an interrupted publication at rename ${failingRename}`, () => {
      const outDir = join(root, `interrupted-${failingRename}`);
      const before = prepareServiceLauncher({ outDir, run: fakeCompiler });
      let calls = 0;
      let targetDirectory;
      assert.throws(
        () =>
          prepareServiceLauncher({
            outDir,
            run: (command, args, options) => {
              const result = fakeCompiler(command, args, options);
              if (command === "cargo") {
                targetDirectory = args[args.indexOf("--target-dir") + 1];
                const file = compilerArtifact(args);
                const bytes = readFileSync(file);
                bytes[511] = 1;
                writeFileSync(file, bytes);
              }
              return result;
            },
            publish: (source, destination) => {
              if (++calls === failingRename) throw new Error("interrupted publication");
              renameSync(source, destination);
            },
          }),
        /interrupted publication/,
      );
      assert.equal(existsSync(targetDirectory), false);
      assert.equal(existsSync(join(outDir, "manifest.json.pending")), true);
      if (failingRename === 1) {
        assert.deepEqual(readServiceLauncherArtifact(outDir, target).manifest, before);
      } else {
        assert.throws(() => readServiceLauncherArtifact(outDir, target), /content.*differs/);
      }
      let compiled = false;
      assert.throws(
        () =>
          prepareServiceLauncher({
            outDir,
            run: () => {
              compiled = true;
            },
          }),
        /partial.*preserve/,
      );
      assert.equal(compiled, false);
    });
  }
  await test("preserves a partial manifest and the staged executable before Cargo", () => {
    const outDir = join(root, "partial-manifest"),
      directory = join(outDir, target),
      staged = join(directory, "service-launcher-v1.exe"),
      pending = join(outDir, "manifest.json.pending");
    mkdirSync(directory, { recursive: true });
    writeFileSync(staged, "existing executable");
    writeFileSync(pending, "retained partial manifest");
    let calls = 0;
    assert.throws(
      () => prepareServiceLauncher({ outDir, run: () => calls++ }),
      /partial.*preserve/,
    );
    assert.equal(calls, 0);
    assert.equal(readFileSync(staged, "utf8"), "existing executable");
    assert.equal(readFileSync(pending, "utf8"), "retained partial manifest");
  });
  await test("rejects a wrong compiled version before publishing", () => {
    const outDir = join(root, "wrong-version");
    assert.throws(
      () =>
        prepareServiceLauncher({
          outDir,
          run: (command, args, options) =>
            command === "cargo"
              ? fakeCompiler(command, args, options)
              : "poracode-service-launcher 2.0.0\n",
        }),
      /compiled helper version differs/,
    );
    assert.equal(existsSync(join(outDir, "manifest.json")), false);
    assert.equal(existsSync(join(outDir, target, "service-launcher-v1.exe.pending.exe")), true);
  });
  await test("rejects non-GUI compiler output before publishing", () => {
    const outDir = join(root, "not-gui");
    assert.throws(
      () =>
        prepareServiceLauncher({
          outDir,
          run: (command, args, options) => {
            const value = fakeCompiler(command, args, options);
            if (command === "cargo") writeFileSync(compilerArtifact(args), "not a GUI executable");
            return value;
          },
        }),
      /not the selected native GUI executable/,
    );
    assert.equal(existsSync(join(outDir, "manifest.json")), false);
  });
  async function fixture(transform) {
    const own = realpathSync.native(mkdtempSync(join(root, "case ü-"))),
      prefix = join(own, "selected prefix"),
      profile = join(own, "profile"),
      release = join(prefix, "releases", "selected-release");
    mkdirSync(join(release, "lib"), { recursive: true });
    copyFileSync(qualified.path, join(prefix, "service-launcher-v1.exe"));
    symlinkSync(release, join(prefix, "current"), "junction");
    const nonce = randomBytes(24).toString("hex"),
      entry = join(release, "lib/server.cjs");
    writeFileSync(
      entry,
      `const fs=require('node:fs');const [flag,profile,mode,...rest]=process.argv.slice(2);if(flag!=='--base-dir'||mode!=='serve')process.exit(64);const bad=['NODE_OPTIONS','NODE_PATH','ELECTRON_RUN_AS_NODE','PORACODE_BASE_DIR','PORACODE_APP_VERSION','PORACODE_UPGRADE_STAGING'].filter(k=>process.env[k]);fs.writeFileSync(profile+'.ready',JSON.stringify({pid:process.pid,parentPid:process.ppid,entrypoint:process.argv[1],rest,bad}));console.log('owned startup output');let code=0;if(rest.length){if(rest[0]!=='--config')process.exit(65);code=JSON.parse(fs.readFileSync(rest[1],'utf8')).exitCode;}const timer=setInterval(()=>{let stop;try{stop=fs.readFileSync(profile+'.stop','utf8')}catch{}if(stop===${JSON.stringify(nonce)}){clearInterval(timer);process.exitCode=code;}},50);const expiry=setTimeout(()=>{clearInterval(timer);process.exitCode=124;},30000);expiry.unref();`,
    );
    const args = ["--run-v1", nonce, realpathSync.native(process.execPath), prefix, profile, ""];
    const child = spawn(
      join(prefix, "service-launcher-v1.exe"),
      transform(args, { own, prefix, profile, entry }),
      {
        windowsHide: true,
        env: {
          ...process.env,
          NODE_OPTIONS: "--invalid-node-option",
          NODE_PATH: join(own, "wrong"),
          ELECTRON_RUN_AS_NODE: "1",
          PORACODE_BASE_DIR: join(own, "wrong-profile"),
          PORACODE_APP_VERSION: "wrong-version",
          PORACODE_UPGRADE_STAGING: "1",
        },
        stdio: "ignore",
      },
    );
    const closed = new Promise((done, reject) => {
      child.once("error", reject);
      child.once("close", (code, signal) => done({ code, signal }));
    });
    return { own, prefix, profile, nonce, child, closed };
  }
  await test("future manifest refuses before compiler or staged-file replacement", () => {
    const future = join(root, "future");
    mkdirSync(future);
    const path = join(future, "manifest.json"),
      before = '{"formatVersion":99,"preserve":"future"}\n';
    writeFileSync(path, before);
    let compiled = false;
    assert.throws(
      () =>
        prepareServiceLauncher({
          outDir: future,
          run: () => {
            compiled = true;
          },
        }),
      /formatVersion/,
    );
    assert.equal(compiled, false);
    assert.equal(readFileSync(path, "utf8"), before);
    const alias = join(root, "checkout alias");
    symlinkSync(process.cwd(), alias, "junction");
    const command = spawnSync(
      process.execPath,
      [join(alias, "scripts", "prepare-service-launcher.mjs"), "--out-dir", future],
      { windowsHide: true, encoding: "utf8" },
    );
    assert.notEqual(
      command.status,
      0,
      "The CLI must execute its refusal through an aliased checkout.",
    );
    assert.match(command.stderr, /formatVersion/);
    assert.equal(readFileSync(path, "utf8"), before);
  });
  await test("future launcher protocol refuses before log or host effects", async () => {
    const f = await fixture((args) => ["--run-v2", ...args.slice(1)]);
    assert.equal((await f.closed).code, 1);
    assert.equal(existsSync(f.profile + ".ready"), false);
    assert.equal(existsSync(join(f.prefix, "service-startup.log")), false);
  });
  await test("native launcher clears ambient launch modes and joins the exact host exit", async () => {
    const f = await fixture((args, { own }) => {
      const config = join(own, "selected configuration.json");
      writeFileSync(config, JSON.stringify({ exitCode: 7 }));
      return [...args.slice(0, -1), config];
    });
    let outcome;
    try {
      for (let i = 0; i < 100 && !existsSync(f.profile + ".ready"); i++) {
        assert.equal(f.child.exitCode, null);
        await delay(50);
      }
      const ready = JSON.parse(readFileSync(f.profile + ".ready", "utf8"));
      assert.deepEqual(ready.bad, []);
      assert.equal(ready.parentPid, f.child.pid);
      assert.equal(
        ready.entrypoint,
        toNamespacedPath(realpathSync.native(join(f.prefix, "current", "lib", "server.cjs"))),
      );
      assert.equal(f.child.exitCode, null);
      assert.equal(ready.rest[0], "--config");
      assert.equal(existsSync(f.profile), false);
    } finally {
      writeFileSync(f.profile + ".stop", f.nonce);
      outcome = await f.closed;
    }
    assert.equal(outcome.code, 7);
    assert.match(
      readFileSync(join(f.prefix, "service-startup.log"), "utf8"),
      /host joined \(exit 7\)/,
    );
  });
  await test("current retargeted outside installed releases refuses before spawn", async () => {
    const f = await fixture((args, { own, prefix, entry }) => {
      const outside = join(own, "outside release");
      mkdirSync(join(outside, "lib"), { recursive: true });
      copyFileSync(entry, join(outside, "lib/server.cjs"));
      unlinkSync(join(prefix, "current"));
      symlinkSync(outside, join(prefix, "current"), "junction");
      return args;
    });
    assert.equal((await f.closed).code, 1);
    assert.equal(existsSync(f.profile + ".ready"), false);
  });
  writeFileSync(
    join(root, "qualification.json"),
    JSON.stringify(
      {
        manifest,
        native: true,
        fixturesJoined: true,
        limits: ["Tests use an owned fake server. Task/owner/upgrade qualification is separate."],
      },
      null,
      2,
    ) + "\n",
  );
}
