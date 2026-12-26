import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";

const EXIT_WAIT_MS = 15_000;

function captureStderr(child) {
  let stderr = "";
  child.stderr?.on("data", (chunk) => {
    stderr += chunk.toString();
  });
  return () => stderr;
}

function assertSupervisorAlive(child, mode, stderr) {
  assert.equal(
    child.exitCode,
    null,
    `${mode} supervisor exited before SIGTERM (code ${String(child.exitCode)}): ${stderr}`,
  );
  assert.equal(
    child.signalCode,
    null,
    `${mode} supervisor was already signaled before SIGTERM (${String(child.signalCode)}): ${stderr}`,
  );
}

async function awaitBoundedExit(exited, mode, getStderr) {
  let timeout;
  try {
    return await Promise.race([
      exited,
      new Promise((_, reject) => {
        timeout = setTimeout(() => {
          reject(
            new Error(
              `${mode} supervisor did not exit within ${EXIT_WAIT_MS}ms after SIGTERM: ${getStderr()}`,
            ),
          );
        }, EXIT_WAIT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timeout);
  }
}

async function waitForMarker(marker, child, mode, getStderr) {
  const deadline = Date.now() + EXIT_WAIT_MS;
  for (;;) {
    try {
      return await readFile(marker, "utf8");
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      if (child.exitCode !== null || child.signalCode !== null) {
        throw new Error(
          `${mode} supervisor exited before its owned child started: ${getStderr()}`,
          {
            cause: error,
          },
        );
      }
      if (Date.now() >= deadline) {
        throw new Error(`${mode} did not start its owned child: ${getStderr()}`, { cause: error });
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
}

async function writeExecutable(path, content) {
  await writeFile(path, content);
  await chmod(path, 0o755);
}

async function writeSupervisorFixture(root) {
  const scripts = join(root, "scripts");
  const bin = join(root, "bin");
  const evidence = join(root, "evidence");
  await Promise.all([
    mkdir(scripts),
    mkdir(bin),
    mkdir(evidence),
    mkdir(join(root, "tests", "native-e2e", "harness"), { recursive: true }),
  ]);
  await Promise.all([
    copyFile(new URL("./native-e2e.mjs", import.meta.url), join(scripts, "native-e2e.mjs")),
    copyFile(
      new URL("./ios-ui-test-shards.mjs", import.meta.url),
      join(scripts, "ios-ui-test-shards.mjs"),
    ),
    writeFile(join(scripts, "remote-v3-ts-register.mjs"), ""),
  ]);
  return { scripts, bin, evidence };
}

async function stopSupervisor(child) {
  if (child && child.exitCode === null && child.signalCode === null) {
    child.kill("SIGKILL");
    await once(child, "exit").catch(() => {});
  }
}

// Run a real supervisor against a deliberately stalled child, without touching
// an installed simulator, a real host, or another worktree's run directories.
for (const mode of ["ios-ui", "android-real"]) {
  void test(
    `${mode} reports an interrupted qualification as a failure`,
    { skip: process.platform === "win32" },
    async () => {
      const scratch = join(process.cwd(), "tmp");
      await mkdir(scratch, { recursive: true });
      const root = await mkdtemp(join(scratch, "native-e2e-signal-"));
      let child;
      try {
        const { scripts, bin, evidence } = await writeSupervisorFixture(root);
        const marker = join(root, "child-started");
        const stalled = `#!/usr/bin/env node
import { existsSync, writeFileSync } from "node:fs";
writeFileSync(process.env.TEST_NATIVE_SIGNAL_MARKER, "ready");
setInterval(() => {
  if (!existsSync(process.env.TEST_NATIVE_SIGNAL_ROOT)) process.exit(0);
}, 100);
`;
        await writeExecutable(join(bin, "xcrun"), stalled);
        await writeFile(join(root, "tests", "native-e2e", "harness", "cli.ts"), stalled);
        child = spawn(process.execPath, [join(scripts, "native-e2e.mjs"), mode], {
          cwd: root,
          env: {
            ...process.env,
            PATH: `${bin}:${process.env.PATH}`,
            RUNNER_TEMP: evidence,
            TEST_NATIVE_SIGNAL_MARKER: marker,
            TEST_NATIVE_SIGNAL_ROOT: root,
            NATIVE_E2E_IOS_SHARD: "",
            NATIVE_E2E_IOS_HID: "0",
            NATIVE_E2E_IOS_PHYSICAL_UDID: "",
            NATIVE_E2E_DEVICE_HOST: "",
            NATIVE_E2E_DEVICE_FORWARD: "",
          },
          stdio: ["ignore", "ignore", "pipe"],
        });
        const getStderr = captureStderr(child);
        const exited = once(child, "exit");
        await waitForMarker(marker, child, mode, getStderr);
        assertSupervisorAlive(child, mode, getStderr());
        assert.equal(child.kill("SIGTERM"), true);
        const [code, signal] = await awaitBoundedExit(exited, mode, getStderr);
        assert.equal(signal, null);
        assert.notEqual(code, 0, "an interrupted qualification must not report success");
      } finally {
        await stopSupervisor(child);
        await rm(root, { recursive: true, force: true });
      }
    },
  );
}

void test(
  "android-real interruption after readiness kills gradle and removes adb reverses",
  { skip: process.platform === "win32" },
  async () => {
    const scratch = join(process.cwd(), "tmp");
    await mkdir(scratch, { recursive: true });
    const root = await mkdtemp(join(scratch, "native-e2e-android-signal-"));
    let child;
    const gradlePidPath = join(root, "gradle.pid");
    const gradleTermPath = join(root, "gradle-term");
    try {
      const { scripts, bin, evidence } = await writeSupervisorFixture(root);
      const runDir = join(root, "harness-run");
      const adbLog = join(root, "adb.log");
      const androidDir = join(root, "android");
      const controlPort = 49211;
      const productionPort = 49212;
      await mkdir(androidDir);

      const harnessScript = `import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const runDir = process.env.TEST_NATIVE_ANDROID_RUN_DIR;
const controlPort = Number(process.env.TEST_NATIVE_ANDROID_CONTROL_PORT);
const productionPort = Number(process.env.TEST_NATIVE_ANDROID_PRODUCTION_PORT);
mkdirSync(join(runDir, "secrets"), { recursive: true });
writeFileSync(
  join(runDir, "ready.json"),
  JSON.stringify({ ports: { control: controlPort, productionHost: productionPort } }),
);
writeFileSync(
  join(runDir, "secrets", "real-peer-pairing.json"),
  JSON.stringify({
    pairingUrl: "http://127.0.0.1:" + productionPort + "/#token=lc_pair_fixture",
  }),
);
process.stderr.write(
  "native-e2e real host ready runDir=" +
    runDir +
    " host=http://127.0.0.1:" +
    productionPort +
    " control=http://127.0.0.1:" +
    controlPort +
    "\\n",
);
setInterval(() => {
  if (!existsSync(process.env.TEST_NATIVE_ANDROID_ROOT)) process.exit(0);
}, 100);
`;
      const adbScript = `#!/bin/sh
printf '%s\\n' "$*" >> "\${TEST_NATIVE_ANDROID_ADB_LOG}"
exit 0
`;
      const gradleScript = `#!/usr/bin/env node
import { existsSync, renameSync, writeFileSync } from "node:fs";
process.on("SIGTERM", () => {
  writeFileSync(process.env.TEST_NATIVE_ANDROID_GRADLE_TERM, "term");
  process.exit(0);
});
// The supervisor can signal us as soon as the complete PID is visible.
const pidPath = process.env.TEST_NATIVE_ANDROID_GRADLE_PID;
writeFileSync(pidPath + ".tmp", String(process.pid));
renameSync(pidPath + ".tmp", pidPath);
setInterval(() => {
  if (!existsSync(process.env.TEST_NATIVE_ANDROID_ROOT)) process.exit(0);
}, 100);
`;
      await writeFile(join(root, "tests", "native-e2e", "harness", "cli.ts"), harnessScript);
      await writeExecutable(join(bin, "adb"), adbScript);
      await writeExecutable(join(androidDir, "gradlew"), gradleScript);

      child = spawn(process.execPath, [join(scripts, "native-e2e.mjs"), "android-real"], {
        cwd: root,
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH}`,
          RUNNER_TEMP: evidence,
          TEST_NATIVE_ANDROID_RUN_DIR: runDir,
          TEST_NATIVE_ANDROID_CONTROL_PORT: String(controlPort),
          TEST_NATIVE_ANDROID_PRODUCTION_PORT: String(productionPort),
          TEST_NATIVE_ANDROID_ADB_LOG: adbLog,
          TEST_NATIVE_ANDROID_ROOT: root,
          TEST_NATIVE_ANDROID_GRADLE_PID: gradlePidPath,
          TEST_NATIVE_ANDROID_GRADLE_TERM: gradleTermPath,
        },
        stdio: ["ignore", "ignore", "pipe"],
      });
      const getStderr = captureStderr(child);
      const exited = once(child, "exit");
      const gradlePidText = await waitForMarker(
        gradlePidPath,
        child,
        "post-readiness android-real",
        getStderr,
      );
      const gradlePid = Number(gradlePidText.trim());
      assert.ok(Number.isInteger(gradlePid) && gradlePid > 0, "fake gradlew must report its pid");
      assertSupervisorAlive(child, "post-readiness android-real", getStderr());
      assert.equal(child.kill("SIGTERM"), true);
      const [code, signal] = await awaitBoundedExit(
        exited,
        "post-readiness android-real",
        getStderr,
      );
      assert.equal(signal, null);
      assert.equal(code, 1, `an interrupted post-readiness journey must exit 1: ${getStderr()}`);

      assert.throws(
        () => process.kill(gradlePid, 0),
        (error) => error?.code === "ESRCH",
        "the stalled gradlew descendant must be gone after supervisor shutdown",
      );
      assert.equal(
        await readFile(gradleTermPath, "utf8"),
        "term",
        "the tracked gradlew child must receive the shutdown SIGTERM before any SIGKILL backstop",
      );
      const adbLogText = await readFile(adbLog, "utf8");
      const adbLines = adbLogText.split(/\r?\n/).filter(Boolean);
      for (const port of [controlPort, productionPort]) {
        assert.ok(
          adbLines.includes(`reverse tcp:${port} tcp:${port}`),
          `fixture must observe the setup reverse for ${port}; adb log:\n${adbLogText}`,
        );
        assert.ok(
          adbLines.includes(`reverse --remove tcp:${port}`),
          `shutdown must remove the reverse for ${port}; adb log:\n${adbLogText}\nsupervisor stderr:\n${getStderr()}`,
        );
      }
    } finally {
      await stopSupervisor(child);
      // Any fixture process missed by a regression exits itself once this root
      // disappears; the test never kills a bare pid and risks pid reuse.
      await rm(root, { recursive: true, force: true });
    }
  },
);
