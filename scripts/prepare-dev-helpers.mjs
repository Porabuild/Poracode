#!/usr/bin/env node

// Stages the host helpers a development app needs, in one process. Running the
// prepare scripts one by one repeats Node startup, the Cargo workspace query and
// toolchain probes for each of them, which is most of a launch with nothing to
// build.

import { execFileSync } from "node:child_process";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { cargoWorkspace, isMain, runNativeHelperPrepare } from "./lib/native-helper-prepare.mjs";
import { spec as chromeNativeHost } from "./prepare-chrome-native-host.mjs";
import { spec as computerUse } from "./prepare-computer-use-helper.mjs";
import { spec as gitHelper } from "./prepare-git-helper.mjs";
import { spec as hook } from "./prepare-hook.mjs";
import { spec as hostd } from "./prepare-hostd.mjs";
import { spec as hostdbWriter } from "./prepare-hostdb-writer.mjs";
import { spec as mcpRelay } from "./prepare-mcp-relay.mjs";
import { spec as usageScanner } from "./prepare-usage-scanner.mjs";

const repoRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));

/** The host daemon comes first: it takes longest and most often fails to build. */
export const DEV_HELPERS = [
  [hostd],
  [hostdbWriter],
  [computerUse, "--dev"],
  [mcpRelay],
  [chromeNativeHost, "--dev"],
  [gitHelper],
  [hook, "--dev"],
  [usageScanner, "--dev"],
];

export function prepareDevHelpers({ prepare = runNativeHelperPrepare } = {}) {
  const workspace = cargoWorkspace(join(repoRoot, "native"));
  for (const [spec, ...flags] of DEV_HELPERS) {
    try {
      prepare(spec, { argv: ["--host-only", ...flags], workspace });
    } catch (error) {
      throw new Error(`[${spec.scriptName}] ${error.message}`, { cause: error });
    }
  }
}

if (isMain(import.meta.url)) {
  try {
    prepareDevHelpers();
    if (process.env.PORACODE_INCLUDE_BLOOD_HELPERS === "1") {
      execFileSync(process.execPath, ["scripts/prepare-blood-helpers.mjs"], {
        cwd: repoRoot,
        stdio: "inherit",
      });
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
