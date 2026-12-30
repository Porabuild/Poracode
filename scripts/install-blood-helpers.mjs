// Consume this run's signed archives. A Linux server archive serves both
// architectures, while desktop packages contain only the matching target. A
// Windows package also takes the programs for WSL from both Linux archives.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import blood from "../build/blood-helpers.cjs";
import { resolveTar, tarCommand } from "./server-host-tools.mjs";
import { isMain } from "./lib/native-helper-prepare.mjs";
import { checkBlood, publishBlood } from "./prepare-blood-helpers.mjs";

const identity = [
  "helper",
  "helperVersion",
  "protocolVersion",
  "remoteProtocolVersion",
  "relayConfigVersion",
  "gitSha",
  "sourceSha256",
];

function archivesFor(platform, arches) {
  if (platform === "darwin")
    return [{ name: "darwin-universal", platform, arches: ["arm64", "x64"], slots: null }];
  const linux = (arch, slots) => ({
    name: "linux-" + arch,
    platform: "linux",
    arches: [arch],
    slots,
  });
  if (platform === "linux") return arches.map((arch) => linux(arch, null));
  const guest = blood
    .layout("win32", arches, true)
    .filter(({ files }) => files.some(({ target }) => target.startsWith("linux-")))
    .map(({ slot }) => slot);
  return [
    { name: "win32-x64", platform, arches, slots: null },
    ...["x64", "arm64"].map((arch) => linux(arch, guest)),
  ];
}

export function installBlood(resources, archives, platform, arches) {
  publishBlood(resources, (root) => {
    const manifests = new Map();
    for (const archive of archivesFor(platform, arches)) {
      const scratch = mkdtempSync(join(archives, "import-"));
      try {
        execFileSync(
          ...tarCommand(resolveTar(), [
            "-xf",
            join(archives, archive.name + ".tar"),
            "-C",
            scratch,
          ]),
        );
        checkBlood(scratch, archive.platform, archive.arches);
        // A macOS package can hold one executor of the universal archive.
        const wanted = archive.platform === "darwin" ? arches : archive.arches;
        for (const { slot, dir, pinned, files } of blood.layout(archive.platform, wanted)) {
          if (archive.slots && !archive.slots.includes(slot)) continue;
          const manifest = JSON.parse(readFileSync(join(scratch, dir, "manifest.json"), "utf8"));
          if (pinned)
            manifest.targets = Object.fromEntries(
              files.map(({ target }) => [target, manifest.targets[target]]),
            );
          const previous = manifests.get(dir);
          if (previous) {
            for (const key of identity)
              assert.equal(previous[key], manifest[key], "Mismatched Blood builds: " + key);
            if (pinned) Object.assign(manifest.targets, previous.targets);
            else {
              manifest.targets.push(...previous.targets);
              Object.assign(manifest.artifacts, previous.artifacts);
            }
          }
          manifests.set(dir, manifest);
          mkdirSync(join(root, dir), { recursive: true });
          for (const target of new Set(files.map((file) => file.target)))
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
