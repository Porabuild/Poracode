// Consume this run's signed archives. A Linux server archive serves both
// architectures, while desktop packages contain only the matching target.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import blood from "../build/blood-helpers.cjs";
import { resolveTar, tarCommand } from "./server-host-tools.mjs";
import { isMain } from "./lib/native-helper-prepare.mjs";
import { checkBlood, publishBlood } from "./prepare-blood-helpers.mjs";

export function installBlood(resources, archives, platform, arches) {
  publishBlood(resources, (root) => {
    const groups = platform === "linux" ? arches.map((arch) => [arch]) : [arches];
    const manifests = new Map();
    for (const group of groups) {
      const name = platform + "-" + (platform === "darwin" ? "universal" : group[0]);
      const scratch = mkdtempSync(join(archives, "import-"));
      try {
        execFileSync(
          ...tarCommand(resolveTar(), ["-xf", join(archives, name + ".tar"), "-C", scratch]),
        );
        checkBlood(scratch, platform, platform === "darwin" ? ["arm64", "x64"] : group);
        for (const { slot, dir, targets } of blood.layout(platform, group)) {
          const manifest = JSON.parse(readFileSync(join(scratch, dir, "manifest.json"), "utf8"));
          if (slot === "execd" && platform === "darwin")
            manifest.targets = Object.fromEntries(
              targets.map((target) => [target, manifest.targets[target]]),
            );
          const previous = manifests.get(dir);
          if (previous) {
            for (const key of [
              "helper",
              "helperVersion",
              "protocolVersion",
              "relayConfigVersion",
              "gitSha",
              "sourceSha256",
            ]) {
              assert.equal(previous[key], manifest[key], "Mismatched Blood builds: " + key);
            }
            if (slot === "execd") Object.assign(manifest.targets, previous.targets);
            else {
              manifest.targets.push(...previous.targets);
              Object.assign(manifest.artifacts, previous.artifacts);
            }
          }
          manifests.set(dir, manifest);
          mkdirSync(join(root, dir), { recursive: true });
          for (const target of targets)
            cpSync(join(scratch, dir, target), join(root, dir, target), {
              recursive: true,
              errorOnExist: true,
              force: false,
            });
          writeFileSync(join(root, dir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
        }
      } finally {
        rmSync(scratch, { recursive: true, force: true });
      }
    }
    checkBlood(root, platform, arches);
  });
}

if (isMain(import.meta.url)) {
  const requested = process.argv[2] === "--server" ? process.argv[3] : null;
  const arches = requested
    ? [
        ...new Set(
          requested.split(",").map((target) => {
            const [platform, arch] = target.split("-");
            assert.equal(platform, process.platform);
            return arch;
          }),
        ),
      ]
    : process.platform === "darwin"
      ? ["arm64", "x64"]
      : [process.arch];
  installBlood(resolve("resources"), resolve("tmp/blood-archives"), process.platform, arches);
}
