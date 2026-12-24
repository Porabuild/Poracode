import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { transformRuntimeClosure } from "./runtime-closure.mjs";

const root = resolve(import.meta.dirname, "..");
const pkg = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8"));
const release = `poracode@${pkg.version}`;
// Run by path: a transitive package also installs a `sentry` command.
const sentryCli = resolve(root, "node_modules/@sentry/cli/dist/bin.cjs");
// Sentry CLI 4 takes one directory per run.
const directories = ["dist/main", "dist/renderer"];

function run(args, options = {}) {
  const result = spawnSync(process.execPath, [sentryCli, ...args], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, SENTRY_CLI_NO_TELEMETRY: "1" },
    stdio: options.allowFailure ? "pipe" : "inherit",
  });
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    if (options.allowFailure) {
      return false;
    }
    process.exit(result.status ?? 1);
  }
  return true;
}

if (!run(["release", "create", release], { allowFailure: true })) {
  run(["release", "view", release]);
}
transformRuntimeClosure(resolve(root, "dist/main"), () => {
  for (const directory of directories) run(["sourcemap", "inject", directory]);
});
// In CI the CLI otherwise waits for Sentry to process each upload and fails when that is slow.
for (const directory of directories) {
  run(["sourcemap", "upload", "--no-wait", "--release", release, directory]);
}
run(["release", "finalize", release]);
