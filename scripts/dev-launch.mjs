import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { watchRuntime } from "./dev-runtime-watch.mjs";
import { agentStatusSeedEnv } from "./lib/agent-status-seed.mjs";
import { CommandSupervisor } from "./native-dev-lib.mjs";
import { resolveDevServerPort } from "./dev-server-port.mjs";
import { sweepStaleSupervisors } from "./sweepStaleSupervisors.mjs";

// Electron-based hosts can inherit this into the development shell.
delete process.env.ELECTRON_RUN_AS_NODE;
const require = createRequire(import.meta.url);
const root = process.cwd();
const commands = new CommandSupervisor();
const env = {
  ...process.env,
  ...agentStatusSeedEnv(),
  VITE_DEV_SERVER_URL:
    process.env.PORACODE_DEV_APP_URL ?? `http://127.0.0.1:${resolveDevServerPort()}`,
};
const userDataDir = process.env.PORACODE_CDP_USER_DATA_DIR?.trim();
let app;
let stoppingApp;
let runtime;
let closed = false;

// Preparation can queue behind other worktrees' Rust builds before it compiles.
const HELPER_TIMEOUT_MS = 30 * 60_000;

function run(script, args = [], timeoutMs = 10 * 60_000) {
  return commands.run(process.execPath, [resolve(root, script), ...args], {
    cwd: root,
    env,
    label: script,
    timeoutMs,
  });
}

/** Helpers that Electron needs at startup but the runtime bundles do not. */
async function prepareHelpers() {
  const wslHelpers = async () => {
    if (process.platform !== "win32") return;
    await run("scripts/prepare-wslfs.mjs", ["--require", "--dev"], HELPER_TIMEOUT_MS);
    await run("scripts/prepare-wslexec.mjs", ["--require", "--dev"], HELPER_TIMEOUT_MS);
    // Optional, and the host looks for it on each request, so Electron does not wait.
    run("scripts/prepare-forge-http.mjs", ["--build-in-wsl"], HELPER_TIMEOUT_MS).catch((error) => {
      if (!closed) console.warn(error.message);
    });
  };
  await Promise.all([run("scripts/prepare-dev-helpers.mjs", [], HELPER_TIMEOUT_MS), wslHelpers()]);
}

async function stopApp() {
  if (stoppingApp) return stoppingApp;
  const child = app;
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  stoppingApp = new Promise((done, reject) => {
    const timer = setTimeout(
      () =>
        reject(new Error("Electron did not finish its shutdown; build outputs were not replaced.")),
      15_000,
    );
    child.once("exit", () => {
      clearTimeout(timer);
      done();
    });
    child.send({ version: 1, type: "poracode-dev-quit" }, (error) => {
      if (error) {
        clearTimeout(timer);
        reject(error);
      }
    });
  });
  try {
    await stoppingApp;
  } finally {
    stoppingApp = undefined;
  }
}

async function close() {
  if (closed) return;
  closed = true;
  await commands.shutdown();
  await stopApp();
  await runtime?.close();
}

for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"])
  process.once(signal, () => {
    void close().catch((error) => {
      console.error(error);
      process.exitCode = 1;
    });
  });

try {
  sweepStaleSupervisors();
  await run("scripts/ensure-native-deps.mjs", ["--electron-native"]);
  // Each runtime bundle records these two launchers, so they must exist first.
  await run(
    "scripts/prepare-pty-job-owner.mjs",
    ["--if-supported", "--host-only"],
    HELPER_TIMEOUT_MS,
  );
  await run("scripts/prepare-execd.mjs", ["--if-supported", "--host-only"], HELPER_TIMEOUT_MS);
  if (!closed) {
    const helpers = prepareHelpers();
    // Awaited together with the runtime below, which reports the failure.
    const helpersReady = helpers.then(
      () => true,
      () => false,
    );
    runtime = await watchRuntime({
      root,
      beforePublish: stopApp,
      onPublished: async ({ isCurrent }) => {
        await Promise.all([
          run("scripts/prepare-wsl-helpers.mjs"),
          run("scripts/prepare-agent-plugins.mjs"),
          run("scripts/wait-dev-server.mjs"),
        ]);
        if (!(await helpersReady) || !isCurrent() || closed) return;
        const child = spawn(
          require("electron"),
          [
            "--require",
            resolve(root, "scripts/dev-electron-hook.cjs"),
            ...(userDataDir ? [`--user-data-dir=${userDataDir}`] : []),
            ".",
          ],
          {
            cwd: root,
            env,
            stdio: ["inherit", "inherit", "inherit", "ipc"],
            windowsHide: process.platform === "win32",
          },
        );
        app = child;
        child.once("exit", (code, signal) => {
          if (app === child) app = undefined;
          console.log(`[dev] Electron exited (${signal ?? code}); waiting for a source change.`);
        });
        await new Promise((done, reject) => {
          child.once("spawn", done);
          child.once("error", reject);
        });
        console.log(`[dev] Electron started (pid ${child.pid}).`);
      },
    });
    if (closed) await runtime.close();
    else await Promise.all([helpers, runtime.ready]);
  }
} catch (error) {
  if (!closed) {
    console.error(error);
    process.exitCode = 1;
    await close();
  }
}
