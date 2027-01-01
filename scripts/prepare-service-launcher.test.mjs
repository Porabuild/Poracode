import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:net";
import {
  copyFileSync,
  existsSync,
  linkSync,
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

function compilerArtifact(args, { env }) {
  const targetDirectory = args[args.indexOf("--target-dir") + 1];
  assert.equal(env.CARGO_BUILD_BUILD_DIR, targetDirectory, "no reused intermediates");
  return join(
    targetDirectory,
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
  const compiled = compilerArtifact(args, options);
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
                const file = compilerArtifact(args, options);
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
            if (command === "cargo")
              writeFileSync(compilerArtifact(args, options), "not a GUI executable");
            return value;
          },
        }),
      /not the selected native GUI executable/,
    );
    assert.equal(existsSync(join(outDir, "manifest.json")), false);
  });
  async function fixture(transform, aliasLib = false) {
    const own = realpathSync.native(mkdtempSync(join(root, "case ü-"))),
      prefix = join(own, "selected prefix"),
      profile = join(own, "profile"),
      release = join(prefix, "releases", "selected-release");
    if (aliasLib) {
      const outside = join(own, "outside lib");
      mkdirSync(outside, { recursive: true });
      mkdirSync(release, { recursive: true });
      symlinkSync(outside, join(release, "lib"), "junction");
    } else {
      mkdirSync(join(release, "lib"), { recursive: true });
    }
    copyFileSync(qualified.path, join(prefix, "service-launcher-v1.exe"));
    symlinkSync(release, join(prefix, "current"), "junction");
    const nonce = randomBytes(24).toString("hex"),
      entry = join(release, "lib/server.cjs");
    writeFileSync(
      entry,
      `const fs=require('node:fs');const [flag,profile,mode,...rest]=process.argv.slice(2);if(flag!=='--base-dir'||mode!=='serve')process.exit(64);const bad=['NODE_OPTIONS','NODE_PATH','ELECTRON_RUN_AS_NODE','PORACODE_BASE_DIR','PORACODE_APP_VERSION','PORACODE_UPGRADE_STAGING'].filter(k=>process.env[k]);fs.writeFileSync(profile+'.ready.tmp',JSON.stringify({pid:process.pid,parentPid:process.ppid,entrypoint:process.argv[1],rest,bad}));fs.renameSync(profile+'.ready.tmp',profile+'.ready');console.log('owned startup output');let code=0;if(rest.length){if(rest[0]!=='--config')process.exit(65);code=JSON.parse(fs.readFileSync(rest[1],'utf8')).exitCode;}const timer=setInterval(()=>{let stop;try{stop=fs.readFileSync(profile+'.stop','utf8')}catch{}if(stop===${JSON.stringify(nonce)}){clearInterval(timer);process.exitCode=code;}},50);const expiry=setTimeout(()=>{clearInterval(timer);process.exitCode=124;},30000);expiry.unref();`,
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
  await test("future manifest refuses before compiler or staged-file replacement", (t) => {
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
    const alias = join(root, "scripts alias");
    symlinkSync(resolve("scripts"), alias, "junction");
    t.after(() => unlinkSync(alias));
    assert(
      !root.startsWith(realpathSync.native(alias) + sep),
      "The alias must not loop back to the fixture.",
    );
    const command = spawnSync(
      process.execPath,
      [join(alias, "prepare-service-launcher.mjs"), "--out-dir", future],
      { windowsHide: true, encoding: "utf8" },
    );
    assert.notEqual(
      command.status,
      0,
      "The CLI must execute its refusal through an aliased scripts directory.",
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

  await test("v1 refuses a hardlinked startup log without modifying its target", async () => {
    let logTarget;
    const f = await fixture((args, { own, prefix }) => {
      logTarget = join(own, "outside log");
      writeFileSync(logTarget, "preserve");
      linkSync(logTarget, join(prefix, "service-startup.log"));
      return args;
    });
    assert.equal((await f.closed).code, 1);
    assert.equal(readFileSync(logTarget, "utf8"), "preserve");
    assert.equal(existsSync(f.profile + ".ready"), false);
  });
  await test("v1 refuses a junctioned lib before opening the log", async () => {
    const f = await fixture((args) => args, true);
    assert.equal((await f.closed).code, 1);
    assert.equal(existsSync(f.profile + ".ready"), false);
    assert.equal(existsSync(join(f.prefix, "service-startup.log")), false);
  });

  const fakeSource = join(root, "fixture.rs"),
    fakeExe = join(root, "fixture.exe");
  writeFileSync(
    fakeSource,
    String.raw`use std::{env,fs,io::Read,net::TcpStream,path::PathBuf,time::Duration};
fn main() {
    let args: Vec<_> = env::args().skip(1).collect();
    let profile = env::var("PORACODE_BASE_DIR").unwrap_or_default();
    if args.len() != 3 || args[0] != "serve" || args[1] != "--root" || args[2] != format!("{profile}.custom-root") || profile.is_empty() {
        std::process::exit(64);
    }
    let base = PathBuf::from(&profile);
    let helpers = ["PORACODE_HOSTD_BIN", "PORACODE_HOSTDB_WRITER_BIN", "PORACODE_EXECD_BIN", "PORACODE_MCP_RELAY_BIN"]
        .map(|key| env::var(key).unwrap_or_default());
    let mut keys: Vec<_> = env::vars_os().filter_map(|(k,_)| {
        let key = k.to_string_lossy().to_uppercase();
        (key.starts_with("PORACODE_") || matches!(key.as_str(),"NODE_OPTIONS"|"NODE_PATH"|"ELECTRON_RUN_AS_NODE")).then_some(key)
    }).collect();
    keys.sort();
    let pinned = env::var("PORACODE_PINNED_SERVICE_V2").unwrap_or_default();
    let report = format!("{profile}\n{}\n{}\n{}\n{}\n{}\n{pinned}\n", helpers[0], helpers[1], helpers[2], helpers[3], keys.join(","));
    fs::write(base.with_extension("report"), report).unwrap();
    let port: u16 = fs::read_to_string(base.with_extension("port")).unwrap().parse().unwrap();
    let mut socket = TcpStream::connect(("127.0.0.1",port)).unwrap();
    socket.set_read_timeout(Some(Duration::from_secs(30))).unwrap();
    let mut byte=[0u8;1];
    if socket.read_exact(&mut byte).is_err() { std::process::exit(70); }
    drop(socket);
    std::process::exit(7);
}`,
  );
  execFileSync("rustc", ["--edition=2021", fakeSource, "-o", fakeExe], { windowsHide: true });
  const sha = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");
  function nativeFixture(alias) {
    const own = realpathSync.native(mkdtempSync(join(root, "native ü-")));
    const prefix = join(own, "selected prefix"),
      profile = join(own, "profile"),
      release = join(prefix, "releases", "selected-release"),
      arch = "win32-" + process.arch;
    const files = [
      join(release, "bin", "poracode.exe"),
      join(release, "resources", "hostd", arch, "poracode-hostd.exe"),
      join(release, "resources", "hostdb-writer", arch, "poracode-hostdb-writer.exe"),
      join(release, "resources", "execd", arch, "execd-v1.exe"),
      join(release, "resources", "wsl-helpers", "mcp-relay", arch, "poracode-mcp-relay.exe"),
    ];
    for (const [index, file] of files.entries()) {
      if (alias === index) {
        const outside = join(own, "outside directory");
        mkdirSync(outside, { recursive: true });
        mkdirSync(dirname(dirname(file)), { recursive: true });
        symlinkSync(outside, dirname(file), "junction");
      } else {
        mkdirSync(dirname(file), { recursive: true });
      }
      copyFileSync(fakeExe, file);
    }
    copyFileSync(qualified.path, join(prefix, "service-launcher-v2.exe"));
    symlinkSync(release, join(prefix, "current"), "junction");
    const nonce = randomBytes(24).toString("hex");
    const args = [
      "--run-native-v2",
      nonce,
      prefix,
      profile,
      ...files.map(sha),
      `${profile}.custom-root`,
    ];
    const env = Object.fromEntries(
      Object.entries(process.env).filter(
        ([key]) => !/^(PORACODE_|NODE_OPTIONS$|NODE_PATH$|ELECTRON_RUN_AS_NODE$)/i.test(key),
      ),
    );
    Object.assign(env, {
      PORACODE_BASE_DIR: join(own, "wrong"),
      PORACODE_HOSTD_BIN: join(own, "wrong.exe"),
      PORACODE_HOSTDB_WRITER_BIN: join(own, "wrong.exe"),
      PORACODE_EXECD_BIN: join(own, "wrong.exe"),
      PORACODE_MCP_RELAY_BIN: join(own, "wrong.exe"),
      PORACODE_PINNED_SERVICE_V2: "0",
      PORACODE_HELPER_BACKEND: "blood",
      PORACODE_CREDSTORE_BIN: join(own, "wrong.exe"),
      PORACODE_UPGRADE_STAGING: "1",
      PORACODE_TEST_SECRET: "synthetic-only",
      NODE_OPTIONS: "--invalid-node-option",
      NODE_PATH: join(own, "wrong"),
      ELECTRON_RUN_AS_NODE: "1",
    });
    return { own, prefix, profile, release, files, args, env };
  }
  await test("native v2 rejects changed or missing digests and malformed input before effects", () => {
    const f = nativeFixture();
    const invalid = [
      [f.args[0], "invalid", ...f.args.slice(2)],
      f.args.slice(0, -1),
      [...f.args, "extra"],
      [...f.args.slice(0, -1), "relative-root"],
      [...f.args.slice(0, 8), f.args[9]],
      ...f.files.map((_, index) =>
        f.args.map((arg, i) => (i === index + 4 ? "0".repeat(64) : arg)),
      ),
    ];
    for (const args of invalid) {
      const result = spawnSync(join(f.prefix, "service-launcher-v2.exe"), args, {
        windowsHide: true,
        env: f.env,
        timeout: 10000,
      });
      assert.equal(result.status, 1);
      assert.equal(existsSync(join(f.prefix, "service-startup.log")), false);
      assert.equal(existsSync(f.profile + ".report"), false);
    }
  });
  await test("native v2 refuses missing images before effects", () => {
    for (let index = 0; index < 5; index++) {
      const f = nativeFixture();
      unlinkSync(f.files[index]);
      const result = spawnSync(join(f.prefix, "service-launcher-v2.exe"), f.args, {
        windowsHide: true,
        env: f.env,
        timeout: 10000,
      });
      assert.equal(result.status, 1);
      assert.equal(existsSync(join(f.prefix, "service-startup.log")), false);
      assert.equal(existsSync(f.profile + ".report"), false);
    }
  });
  await test("native v2 refuses aliased binaries and logs before effects", () => {
    for (const alias of [0, 1, 2, 3, 4, "log"]) {
      const f = nativeFixture(alias);
      const outside = join(f.own, "outside log");
      if (alias === "log") {
        writeFileSync(outside, "preserve");
        linkSync(outside, join(f.prefix, "service-startup.log"));
      }
      const result = spawnSync(join(f.prefix, "service-launcher-v2.exe"), f.args, {
        windowsHide: true,
        env: f.env,
        timeout: 10000,
      });
      assert.equal(result.status, 1);
      assert.equal(existsSync(f.profile + ".report"), false);
      if (alias === "log") assert.equal(readFileSync(outside, "utf8"), "preserve");
      else assert.equal(existsSync(join(f.prefix, "service-startup.log")), false);
    }
  });
  await test("native v2 pins all binaries, sanitizes environment and joins exact exit", async () => {
    const f = nativeFixture(),
      server = createServer();
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    writeFileSync(f.profile + ".port", String(server.address().port));
    const connected = once(server, "connection");
    const child = spawn(join(f.prefix, "service-launcher-v2.exe"), f.args, {
      windowsHide: true,
      env: f.env,
      stdio: "ignore",
    });
    const closed = new Promise((done, reject) => {
      child.once("error", reject);
      child.once("close", (code, signal) => done({ code, signal }));
    });
    let socket;
    try {
      [socket] = await Promise.race([
        connected,
        closed.then((result) => {
          throw new Error("Launcher exited before fixture connected: " + result.code);
        }),
      ]);
      assert.equal(child.exitCode, null);
      const report = readFileSync(f.profile + ".report", "utf8").split("\n");
      assert.deepEqual(report.slice(0, 5), [f.profile, ...f.files.slice(1)]);
      assert.deepEqual(report[5].split(","), [
        "PORACODE_BASE_DIR",
        "PORACODE_EXECD_BIN",
        "PORACODE_HOSTDB_WRITER_BIN",
        "PORACODE_HOSTD_BIN",
        "PORACODE_MCP_RELAY_BIN",
        "PORACODE_PINNED_SERVICE_V2",
      ]);
      assert.equal(report[6], "1");
      for (const file of f.files) {
        assert.throws(() => renameSync(dirname(file), join(f.own, "moved")), /EPERM|EBUSY|EACCES/);
        assert.throws(() => writeFileSync(file, "changed"), /EPERM|EBUSY|EACCES/);
      }
      socket.end(Buffer.from([1]));
      assert.equal((await closed).code, 7);
      assert.match(readFileSync(join(f.prefix, "service-startup.log"), "utf8"), /exit 7/);
    } finally {
      if (socket && !socket.writableEnded && !socket.destroyed) socket.end(Buffer.from([1]));
      if (!socket && child.exitCode === null) child.kill();
      try {
        await closed;
      } finally {
        socket?.destroy();
        await new Promise((done) => server.close(done));
      }
    }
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
