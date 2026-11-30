import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";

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
        const scripts = join(root, "scripts");
        const bin = join(root, "bin");
        const evidence = join(root, "evidence");
        const marker = join(root, "child-started");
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
        const stalled = `#!/usr/bin/env node\nimport { writeFileSync } from 'node:fs';\nwriteFileSync(process.env.TEST_NATIVE_SIGNAL_MARKER, 'ready');\nsetInterval(() => {}, 1000);\n`;
        await writeFile(join(bin, "xcrun"), stalled);
        await chmod(join(bin, "xcrun"), 0o755);
        await writeFile(join(root, "tests", "native-e2e", "harness", "cli.ts"), stalled);
        child = spawn(process.execPath, [join(scripts, "native-e2e.mjs"), mode], {
          cwd: root,
          env: {
            ...process.env,
            PATH: `${bin}:${process.env.PATH}`,
            RUNNER_TEMP: evidence,
            TEST_NATIVE_SIGNAL_MARKER: marker,
            NATIVE_E2E_IOS_SHARD: "",
            NATIVE_E2E_IOS_HID: "0",
            NATIVE_E2E_IOS_PHYSICAL_UDID: "",
            NATIVE_E2E_DEVICE_HOST: "",
            NATIVE_E2E_DEVICE_FORWARD: "",
          },
          stdio: ["ignore", "ignore", "pipe"],
        });
        let stderr = "";
        child.stderr.on("data", (chunk) => {
          stderr += chunk.toString();
        });
        const exited = once(child, "exit");
        const deadline = Date.now() + 15_000;
        while (true) {
          try {
            await readFile(marker);
            break;
          } catch (error) {
            if (error.code !== "ENOENT") throw error;
            if (child.exitCode !== null || Date.now() >= deadline)
              throw new Error(`${mode} did not start its owned child: ${stderr}`, { cause: error });
            await new Promise((resolve) => setTimeout(resolve, 25));
          }
        }
        assert.equal(child.kill("SIGTERM"), true);
        const [code, signal] = await exited;
        assert.equal(signal, null);
        assert.notEqual(code, 0, "an interrupted qualification must not report success");
      } finally {
        if (child && child.exitCode === null && child.signalCode === null) {
          child.kill("SIGKILL");
          await once(child, "exit").catch(() => {});
        }
        await rm(root, { recursive: true, force: true });
      }
    },
  );
}
