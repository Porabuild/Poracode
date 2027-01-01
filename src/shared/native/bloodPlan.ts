import { execFile } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, sep } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { experimentalRuntimeSchema, type ExperimentalRuntime } from "@/shared/experimentalRuntime";

import { launchEnvironment } from "./launchEnvironment";
import { programs, programPath, verifyProgram, verifyProgramSignatures } from "./bloodPrograms";
const run = promisify(execFile);
const pathsSchema = z.object({
  execd: z.string(),
  credstore: z.string(),
  "mcp-relay": z.string(),
  "git-helper": z.string(),
  "usage-scanner": z.string(),
  relay: z.string(),
  hook: z.string(),
  "chrome-native-host": z.string(),
  // Only the systems that run these programs report them.
  wslfs: z.string().optional(),
  wslexec: z.string().optional(),
  "service-launcher": z.string().optional(),
  "pty-job-owner": z.string().optional(),
});
type Slot = keyof z.infer<typeof pathsSchema>;
const slots = Object.keys(pathsSchema.shape) as Slot[];
const everywhere = slots.filter((slot) => !pathsSchema.shape[slot].isOptional());
const platformSlots: Partial<Record<NodeJS.Platform, readonly Slot[]>> = {
  linux: ["wslfs", "wslexec"],
  win32: ["service-launcher", "pty-job-owner"],
};
const replySchema = z.object({ status: experimentalRuntimeSchema, paths: pathsSchema });
export type Paths = z.infer<typeof pathsSchema> &
  Partial<Record<(typeof programs)[number], string>>;

const nestedSlots = new Set<Slot>([
  "hook",
  "usage-scanner",
  "git-helper",
  "mcp-relay",
  "wslfs",
  "wslexec",
]);
function expectedHelper(resources: string, slot: Slot, platform: NodeJS.Platform, arch: string) {
  const target =
    platform === "darwin" && slot !== "execd" ? "darwin-universal" : `${platform}-${arch}`;
  const folder = nestedSlots.has(slot) ? join("wsl-helpers", slot) : slot;
  const stem = slot === "execd" || slot === "service-launcher" ? `${slot}-v1` : `poracode-${slot}`;
  return join(
    resources,
    "blood-helpers",
    folder,
    target,
    platform === "win32" ? `${stem}.exe` : stem,
  );
}

// The default Rust launch checks presence without executing unselected helpers.
export function installed(resources: string): boolean {
  try {
    return localFiles(resources).every((file) => {
      const dir = dirname(dirname(file));
      return lstatSync(file).isFile() && lstatSync(join(dir, "manifest.json")).isFile();
    });
  } catch {
    return false;
  }
}

/** Every program of this system was verified and lies in the Blood bundle. */
export function completeSet(
  { status, paths }: z.infer<typeof replySchema>,
  resources: string,
  platform: NodeJS.Platform,
  arch: string = process.arch,
) {
  if (status.requestedBackend !== "blood" || status.fallbackReason || !isAbsolute(resources))
    return false;
  return [...everywhere, ...(platformSlots[platform] ?? [])].every((slot) => {
    const path = paths[slot];
    return (
      path?.replaceAll("/", sep) === expectedHelper(resources, slot, platform, arch) &&
      status.helpers.some(
        (helper) =>
          helper.helper === `poracode-${slot}` &&
          helper.platform === platform &&
          helper.arch === arch,
      )
    );
  });
}

function localFiles(resources: string) {
  return [
    ...[...everywhere, ...(platformSlots[process.platform] ?? [])].map((slot) =>
      expectedHelper(resources, slot, process.platform, process.arch),
    ),
    ...programs.map((slot) => programPath(resources, slot)),
  ];
}

export async function verifiedBloodPlan(
  hostd: string,
  resources: string,
): Promise<{
  paths?: Paths;
  status?: ExperimentalRuntime;
  failure?: ExperimentalRuntime["fallbackReason"];
}> {
  if (!isAbsolute(resources) || !installed(resources)) return { failure: "missing" };
  try {
    await verifyProgramSignatures(localFiles(resources));
    const { stdout } = await run(hostd, ["--helper-plan-v1", resources], {
      env: launchEnvironment(process.env),
      timeout: 4500,
      killSignal: "SIGKILL",
      maxBuffer: 64 * 1024,
      windowsHide: true,
      encoding: "utf8",
    });
    const reply = replySchema.parse(JSON.parse(stdout));
    const { status, paths } = reply;
    if (
      status.activeBackend !== "blood" ||
      !status.available ||
      !completeSet(reply, resources, process.platform)
    )
      return { status, failure: status.fallbackReason ?? "invalid" };
    const extra = await Promise.allSettled(programs.map((slot) => verifyProgram(resources, slot)));
    const verified: ExperimentalRuntime["helpers"] = [];
    for (const result of extra) {
      if (result.status === "rejected") return { failure: "invalid" };
      verified.push(result.value);
    }
    return {
      paths: {
        ...paths,
        ...Object.fromEntries(programs.map((slot) => [slot, programPath(resources, slot)])),
      },
      status: { ...status, helpers: [...status.helpers, ...verified] },
    };
  } catch {
    return { failure: "invalid" };
  }
}

const overrides = {
  PORACODE_EXECD_PATH: "execd",
  PORACODE_EXECD_BIN: "execd",
  PORACODE_CREDSTORE_BIN: "credstore",
  PORACODE_MCP_RELAY_BIN: "mcp-relay",
  PORACODE_GIT_HELPER_BIN: "git-helper",
  PORACODE_USAGE_SCANNER_BIN: "usage-scanner",
  PORACODE_HOSTD_BIN: "hostd",
  PORACODE_HOSTDB_WRITER_BIN: "hostdb-writer",
  PORACODE_COMPUTER_USE_HELPER_BIN: "computer-use",
  PORACODE_CLI_BIN: "cli",
  PORACODE_HOOK_BIN: "hook",
  PORACODE_CHROME_NATIVE_HOST_BIN: "chrome-native-host",
  PORACODE_RELAY_BIN: "relay",
} as const;

export function configureProgramPaths(env: NodeJS.ProcessEnv, paths: Paths | undefined) {
  for (const key of Object.keys(env)) {
    if (
      Object.hasOwn(overrides, key.toUpperCase()) ||
      key.toUpperCase() === "PORACODE_COMPUTER_USE_HELPER_ROOT"
    )
      delete env[key];
  }
  if (!paths) return;
  for (const [key, slot] of Object.entries(overrides)) {
    if (paths[slot]) env[key] = paths[slot];
  }
  if (paths["computer-use"])
    env.PORACODE_COMPUTER_USE_HELPER_ROOT = dirname(dirname(paths["computer-use"]));
}

export function bloodRequested(root: string) {
  const override = process.env.PORACODE_HELPER_BACKEND;
  if (override === "rust" || override === "blood") return override === "blood";
  try {
    const file = join(root, "settings.json");
    const info = lstatSync(file);
    if (!info.isFile() || info.size > 16 * 1024 * 1024) return false;
    const value: unknown = JSON.parse(readFileSync(file, "utf8"));
    return (
      !!value &&
      typeof value === "object" &&
      "bloodHelpersBackend" in value &&
      value.bloodHelpersBackend === "blood"
    );
  } catch {
    return false;
  }
}
