#!/usr/bin/env node
// Headless browser verification CLI over the deterministic WireLab stages.
// Launches Vite (web/PWA target) + WireLab on ephemeral ports, auto-pairs
// headless Playwright Chromium, asserts console/pageerror/overflow invariants,
// and writes combined labeled screenshots + JSON evidence report.

import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const entryPath = join(repoRoot, "tests/native-e2e/mobileSmoke/verifySurface.ts");
const tsRegisterPath = new URL("./remote-v3-ts-register.mjs", import.meta.url).href;

const child = spawn(
  process.execPath,
  [
    "--import",
    tsRegisterPath,
    "--no-warnings=ExperimentalWarning",
    entryPath,
    ...process.argv.slice(2),
  ],
  {
    cwd: repoRoot,
    stdio: "inherit",
  },
);

for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill(sig);
    }
  });
}

child.on("exit", (code, signal) => {
  process.exit(code ?? (signal ? 1 : 0));
});
