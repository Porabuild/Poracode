import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, lstatSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import {
  COMPUTER_USE_HELPER_PROTOCOL_VERSION,
  computerUseHelperHelloSchema,
} from "../contracts/computerUse";
import { HOSTDB_WRITER_PROTOCOL_VERSION } from "../contracts/hostdbWriterArtifact";
import { computeDatabaseRegistryDigest, LATEST_SCHEMA_VERSION } from "../host/db/databaseRegistry";
import { PORACODE_REMOTE_PROTOCOL_VERSION } from "../remote/protocol/core";
import { launchEnvironment } from "./launchEnvironment";

const run = promisify(execFile);
const specs = {
  hostd: { version: "0.2.0", protocol: 1 },
  "hostdb-writer": { version: "0.2.0", protocol: HOSTDB_WRITER_PROTOCOL_VERSION },
  "computer-use": { version: "0.5.1", protocol: COMPUTER_USE_HELPER_PROTOCOL_VERSION },
  cli: { version: "0.1.0", protocol: 1 },
} as const;
type Program = keyof typeof specs;
export const programs = Object.keys(specs) as Program[];

export function programPath(
  resources: string,
  slot: Program,
  platform = process.platform,
  arch: string = process.arch,
) {
  const target = platform === "darwin" ? "darwin-universal" : `${platform}-${arch}`;
  const folder = join("blood-helpers", slot === "computer-use" ? "computer-use-helper" : slot);
  return join(resources, folder, target, `poracode-${slot}${platform === "win32" ? ".exe" : ""}`);
}

const recordSchema = z.object({
  bytes: z
    .number()
    .int()
    .positive()
    .max(64 * 1024 * 1024),
  sha256: z.string().regex(/^[0-9a-f]{64}$/u),
  relativePath: z.string().optional(),
});
const manifestSchema = z
  .object({
    helper: z.string(),
    helperVersion: z.string(),
    protocolVersion: z.number(),
    targets: z.array(z.string()),
    artifacts: z.record(z.string(), recordSchema),
  })
  .loose();
function requireValid(condition: unknown): asserts condition {
  if (!condition) throw new Error("Invalid Blood program.");
}

function probeOptions() {
  return {
    env: launchEnvironment(process.env),
    timeout: 4500,
    killSignal: "SIGKILL" as const,
    maxBuffer: 65536,
    windowsHide: true,
    encoding: "utf8" as const,
  };
}

export async function verifyProgramSignatures(files: readonly string[]) {
  if (process.platform === "darwin") {
    await run(
      "/usr/bin/codesign",
      ["--verify", "--strict", "--all-architectures", ...files],
      probeOptions(),
    );
  } else if (process.platform === "win32") {
    const system = process.env.SystemRoot;
    requireValid(system);
    const options = probeOptions();
    options.env.PORACODE_VERIFY_FILES = JSON.stringify(files);
    await run(
      join(system, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "$ErrorActionPreference='Stop'; foreach ($file in (ConvertFrom-Json $env:PORACODE_VERIFY_FILES)) { if ((Get-AuthenticodeSignature -LiteralPath $file).Status -ne 'Valid') { exit 1 } }",
      ],
      options,
    );
  }
}

// The v1 native plan predates these four programs. Never take their paths
// from that reply. Validate the same target records as the packager.
export async function verifyProgram(resources: string, slot: Program) {
  const path = programPath(resources, slot);
  const dir = dirname(dirname(path));
  const target =
    process.platform === "darwin" ? "darwin-universal" : `${process.platform}-${process.arch}`;
  for (let parent = dirname(path); parent !== resources; parent = dirname(parent)) {
    requireValid(parent !== dirname(parent) && lstatSync(parent).isDirectory());
  }
  const file = join(dir, "manifest.json");
  const info = lstatSync(file);
  requireValid(info.isFile() && info.size <= 65536);
  const manifest = manifestSchema.parse(JSON.parse(readFileSync(file, "utf8")));
  const record = manifest.artifacts[target];
  const helper = `poracode-${slot}`;
  const { version: helperVersion, protocol: protocolVersion } = specs[slot];
  const binary = lstatSync(path);
  requireValid(
    manifest.helper === helper &&
      manifest.helperVersion === helperVersion &&
      manifest.protocolVersion === protocolVersion &&
      manifest.targets.includes(target) &&
      record &&
      (!record.relativePath ||
        record.relativePath ===
          `${target}/${helper}${process.platform === "win32" ? ".exe" : ""}`) &&
      binary.isFile() &&
      binary.size === record.bytes,
  );
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  requireValid(hash.digest("hex") === record.sha256);
  const { stdout } = await run(path, ["--hello"], probeOptions());
  const hello = z.record(z.string(), z.unknown()).parse(JSON.parse(stdout));
  requireValid(hello.helperVersion === helperVersion && hello.protocolVersion === protocolVersion);
  if (slot !== "computer-use") requireValid(hello.helper === helper);
  if (slot !== "hostdb-writer")
    requireValid(hello.platform === process.platform && hello.arch === process.arch);
  switch (slot) {
    case "cli":
      requireValid(manifest.clientProtocolVersion === protocolVersion);
      break;
    case "computer-use": {
      const data = computerUseHelperHelloSchema.parse(hello);
      requireValid(
        data.minClientProtocolVersion === 1 &&
          manifest.minClientProtocolVersion === 1 &&
          manifest.clientProtocolVersion === protocolVersion &&
          data.lockedUse?.active === false &&
          data.lockedUse.supported === (process.platform === "darwin"),
      );
      break;
    }
    case "hostdb-writer":
      requireValid(
        manifest.formatVersion === 1 &&
          hello.latestSchemaVersion === LATEST_SCHEMA_VERSION &&
          manifest.latestSchemaVersion === LATEST_SCHEMA_VERSION &&
          hello.registryDigest === computeDatabaseRegistryDigest() &&
          manifest.registryDigest === hello.registryDigest,
      );
      break;
    case "hostd": {
      const capabilities = z.array(z.string()).parse(hello.capabilities);
      requireValid(
        manifest.clientProtocolVersion === protocolVersion &&
          hello.remoteProtocolVersion === PORACODE_REMOTE_PROTOCOL_VERSION &&
          manifest.remoteProtocolVersion === hello.remoteProtocolVersion &&
          [
            "owner-lease-v1",
            "data-fence-v1",
            "embedded-hostdb-v1",
            "managed-stdio-v2",
            "remote-http-v1",
          ].every((c) => capabilities.includes(c)) &&
          z
            .array(z.string())
            .parse(manifest.capabilities)
            .every((c) => capabilities.includes(c)),
      );
      break;
    }
  }
  return { helper, helperVersion, protocolVersion, platform: process.platform, arch: process.arch };
}
