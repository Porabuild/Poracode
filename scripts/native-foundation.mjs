import { execFileSync } from "node:child_process";
import { readFileSync, mkdirSync, rmSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { classifyChanges } from "./ci-change-scope.mjs";
import { withHeavyGate } from "./heavy-run-gate.mjs";
import { collectChanges } from "./test-local.mjs";

export function foundationOptions(full) {
  // Dedicated load processes and throttled payload cases are release qualifications.
  const exclude = ["gitBurstQualification", "sharedHostLoadProfile"];
  if (!full) exclude.push("largePayloadCompression");
  return {
    args: exclude.map((name) => `--exclude=**/${name}.test.ts`),
    env: { NATIVE_E2E_TEST_TIMEOUT_MS: "180000", PORACODE_CONSTRAINED_FAST: full ? "0" : "1" },
  };
}

export function requireHostEvidence(xml) {
  for (const [name, minimum] of [
    ["realHost.smoke.test.ts", 2],
    ["realHostObservableEffects.test.ts", 1],
    ["sharedHostConcurrency.test.ts", 6],
  ]) {
    const suite = xml.match(/<testsuite\s[^>]*>/gu)?.find((tag) => tag.includes(` name="${name}"`));
    const attrs = Object.fromEntries(
      Array.from((suite ?? "").matchAll(/([A-Za-z]+)="([^"]*)"/gu), ([, key, value]) => [
        key,
        value,
      ]),
    );
    if (
      !(Number(attrs.tests) >= minimum) ||
      attrs.skipped !== "0" ||
      attrs.failures !== "0" ||
      attrs.errors !== "0"
    ) {
      throw new Error(`Missing or incomplete host evidence for ${name}: ${suite ?? "absent"}`);
    }
  }
  for (const title of [
    "starts the built headless host and walks environment/pair/token/ticket/socket",
    "stalled receiver and offline replayer leave the healthy client untouched",
  ]) {
    if (!xml.includes(title)) throw new Error(`Missing host testcase: ${title}`);
  }
}

async function main() {
  if (process.argv.includes("--affected")) {
    const paths = collectChanges({ since: "origin/master" }).map(({ path }) => path);
    if (!classifyChanges(paths).nativeShared) {
      console.log("Skipping native foundation per CI change scope.");
      return;
    }
  }
  await withHeavyGate(
    (gateEnv) => {
      const out = process.env.RUNNER_TEMP || "tmp";
      mkdirSync(out, { recursive: true });
      const report = resolve(out, "native-e2e-junit.xml");
      const full = process.env.FULL_QUALIFICATION === "true";
      const baseEnv = {
        ...process.env,
        ...gateEnv,
        ...(!process.env.PORACODE_NATIVE_CARGO_PROFILE && !process.env.CI && !full
          ? { PORACODE_NATIVE_CARGO_PROFILE: "ci-release" }
          : {}),
      };
      for (const task of [
        "codex-protocol:gen",
        "build:electron",
        "prepare:server-native",
        "prepare:package-assets",
      ]) {
        execFileSync("bun", ["run", task], { stdio: "inherit", env: baseEnv });
      }
      for (const file of ["dist/main/server.cjs", "dist/server-native/overlay.json"]) {
        if (!statSync(file).isFile()) throw new Error(`Missing server file: ${file}`);
      }
      if (!statSync("resources/wsl-helpers").isDirectory()) throw new Error("Missing WSL helpers");
      const { args, env } = foundationOptions(full);
      const options = { stdio: "inherit", env: { ...baseEnv, ...env } };
      execFileSync(process.execPath, ["--test", "scripts/native-e2e.test.mjs"], options);
      rmSync(report, { force: true });
      execFileSync(
        "bun",
        [
          "run",
          "vitest",
          "run",
          "--config",
          "tests/native-e2e/vitest.config.ts",
          ...args,
          "--reporter=default",
          "--reporter=junit",
          `--outputFile.junit=${report}`,
        ],
        options,
      );
      requireHostEvidence(readFileSync(report, "utf8"));
    },
    { command: "native-foundation.mjs" },
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
