import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { stopOwnedProcess, stopOwnedProcesses } from "./smoke-owned-process.mjs";

void test(
  "cancellation during the first session write never starts the runtime build",
  { skip: process.platform === "win32" },
  async () => {
    const temporary = await mkdtemp(join(tmpdir(), "poracode-cancel-before-build-"));
    const root = join(temporary, "session");
    const buildAttempted = join(temporary, "build-started");
    const signalDelivered = join(temporary, "sigint-delivered");
    const preload = join(temporary, "cancel-on-session-write.cjs");
    try {
      // Cancellation happens before the launcher consumes any fixture data.
      await mkdir(join(root, "project", ".git"), { recursive: true });
      await mkdir(join(root, "data"));
      await writeFile(join(root, "data", "state.sqlite"), "unused fixture");
      await writeFile(
        preload,
        `
        const fs = require("node:fs");
        const fsp = require("node:fs/promises");
        const cp = require("node:child_process");
        const { once } = require("node:events");
        let requested = false;
        const write = fsp.writeFile;
        fsp.writeFile = async function (...args) {
          await write.apply(this, args);
          if (!requested && String(args[0]).startsWith(${JSON.stringify(join(root, "session.json."))})) {
            requested = true;
            // The runner registered its handler before this listener.
            // Signal listeners alone don't keep Node alive at the top-level await.
            const keepAlive = setInterval(() => {}, 1_000);
            try {
              if (process.exitCode !== undefined) throw new Error("Launcher was already stopping");
              // Bound the signal wait separately from the launcher deadline.
              const delivered = once(process, "SIGINT", { signal: AbortSignal.timeout(5_000) });
              process.kill(process.pid, "SIGINT");
              await delivered;
              // requestStop sets exitCode synchronously in the earlier listener.
              if (process.exitCode !== 0) throw new Error("Launcher did not handle SIGINT");
              await write.call(this, ${JSON.stringify(signalDelivered)}, "SIGINT");
            } finally {
              clearInterval(keepAlive);
            }
          }
        };
        cp.spawn = function (command, args) {
          if (args?.some(value => String(value).endsWith("prepare-smoke-runtime.mjs"))) {
            fs.writeFileSync(${JSON.stringify(buildAttempted)}, "attempted");
            throw new Error("Build started after cancellation");
          }
          throw new Error("Unexpected subprocess in cancellation fixture: " + command);
        };
        require("node:module").syncBuiltinESMExports();
      `,
      );
      const launcher = spawn(
        process.execPath,
        [
          "--import",
          fileURLToPath(new URL("./smoke-desktop-state.fixture.mjs", import.meta.url)),
          fileURLToPath(new URL("./run-poracode-smoke.mjs", import.meta.url)),
          "--launch-only",
          "--new",
          "--mode",
          "mock",
          "--reuse-fixture",
          "--root",
          root,
        ],
        {
          env: { ...process.env, NODE_OPTIONS: `--require=${JSON.stringify(preload)}` },
          detached: true,
          stdio: ["ignore", "ignore", "inherit"],
        },
      );
      const closed = new Promise((resolve) => launcher.once("close", resolve));
      // Keep the 10 s launcher budget. A signal used to clean up after the
      // deadline may stop the session cleanly, but the wait has already failed.
      try {
        const [code, signal] = await once(launcher, "close", {
          signal: AbortSignal.timeout(10_000),
        });
        assert.deepEqual([code, signal], [0, null], "launcher must exit cleanly");
      } finally {
        await stopOwnedProcess(launcher, { graceMs: 1_000 });
        await closed;
      }
      assert.equal(await readFile(signalDelivered, "utf8"), "SIGINT");
      await assert.rejects(readFile(buildAttempted), { code: "ENOENT" });
      assert.equal(JSON.parse(await readFile(join(root, "session.json"), "utf8")).state, "stopped");
    } finally {
      await rm(temporary, { recursive: true, force: true });
    }
  },
);

void test(
  "stopping a build joins a descendant that outlives its wrapper and ignores SIGINT",
  { skip: process.platform === "win32" },
  async () => {
    const descendantSource =
      'process.on("SIGINT",()=>{});process.send("ready");setInterval(()=>{},1000);';
    const wrapperSource = `const {spawn}=require("node:child_process");const child=spawn(process.execPath,["-e",${JSON.stringify(descendantSource)}],{stdio:["ignore","ignore","ignore","ipc"]});child.once("message",()=>process.send({pid:child.pid}));setInterval(()=>{},1000);`;
    const wrapper = spawn(process.execPath, ["-e", wrapperSource], {
      detached: true,
      stdio: ["ignore", "ignore", "ignore", "ipc"],
    });
    let descendantPid;
    try {
      [{ pid: descendantPid }] = await once(wrapper, "message");
      await stopOwnedProcess(wrapper, { graceMs: 100 });
      assert.equal(
        isExecuting(descendantPid),
        false,
        "the ignored first signal must not leave a build descendant executing",
      );
    } finally {
      if (isExecuting(descendantPid)) process.kill(descendantPid, "SIGKILL");
      if (wrapper.exitCode === null && wrapper.signalCode === null) wrapper.kill("SIGKILL");
      if (wrapper.connected) wrapper.disconnect();
    }
  },
);

void test(
  "a stopped child record cannot authorize signaling a reused live PID",
  { skip: process.platform === "win32" },
  async () => {
    const unrelated = spawn(
      process.execPath,
      ["-e", 'process.send("ready");setInterval(()=>{},1000);'],
      { detached: true, stdio: ["ignore", "ignore", "ignore", "ipc"] },
    );
    try {
      await once(unrelated, "message");
      await assert.rejects(
        stopOwnedProcess({ pid: unrelated.pid, exitCode: 0, signalCode: null }),
        /Cannot safely reclaim/,
      );
      assert.equal(isExecuting(unrelated.pid), true);
    } finally {
      await stopOwnedProcess(unrelated, { graceMs: 100 });
    }
  },
);

function isExecuting(pid) {
  if (!pid) return false;
  try {
    return !/^Z/.test(
      execFileSync("ps", ["-p", String(pid), "-o", "stat="], { encoding: "utf8" }).trim(),
    );
  } catch {
    return false;
  }
}

void test(
  "an unconfirmed app stop still stops its owned renderer sibling and retains the failure",
  { skip: process.platform === "win32" },
  async () => {
    const start = () => {
      const child = spawn(
        process.execPath,
        ["-e", 'process.send("ready");setInterval(()=>{},1000);'],
        { detached: true, stdio: ["ignore", "ignore", "pipe", "ipc"] },
      );
      const closed = new Promise((resolve) => child.once("close", resolve));
      child.on("error", () => {});
      const ready = once(child, "message");
      void ready.catch(() => {});
      return { child, closed, ready };
    };
    const refused = start();
    const renderer = start();
    try {
      await Promise.all([refused.ready, renderer.ready]);
      const stoppedRecord = { pid: refused.child.pid, exitCode: 0, signalCode: null };
      await assert.rejects(
        stopOwnedProcesses([undefined, stoppedRecord, renderer.child], { graceMs: 100 }),
        (error) =>
          error instanceof AggregateError &&
          error.errors.length === 1 &&
          /Cannot safely reclaim/.test(error.errors[0].message),
      );
      assert.equal(isExecuting(refused.child.pid), true, "the refused group must remain untouched");
      assert.equal(isExecuting(renderer.child.pid), false, "the owned sibling must still stop");
    } finally {
      await stopOwnedProcesses([refused.child, renderer.child], { graceMs: 100 });
      await Promise.all([refused.closed, renderer.closed]);
    }
  },
);

void test(
  "the app can flush to its backend before the group is interrupted",
  { skip: process.platform === "win32" },
  async () => {
    const backend =
      'process.on("SIGINT",()=>process.exit(2));process.once("message",()=>process.exit(0));process.send("ready");';
    const app = `
      const child = require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(backend)}], {stdio:["ignore","ignore","ignore","ipc"]});
      process.once("SIGINT", () => setTimeout(() => child.send("flush"), 50));
      child.once("message", () => process.send("ready"));
      child.once("exit", code => process.exit(code ?? 1));
    `;
    const appProcess = spawn(process.execPath, ["-e", app], {
      detached: true,
      stdio: ["ignore", "ignore", "ignore", "ipc"],
    });
    try {
      await once(appProcess, "message");
      await stopOwnedProcesses([appProcess], { appProcess });
      assert.equal(appProcess.exitCode, 0);
    } finally {
      await stopOwnedProcess(appProcess);
    }
  },
);
