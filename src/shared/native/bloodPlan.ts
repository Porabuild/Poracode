import { execFile } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, sep, resolve } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { isBloodHelperPath } from "./launchEnvironment";
import {
  experimentalRuntimeSchema,
  type ExperimentalRuntime,
  type HelperBackend,
} from "@/shared/experimentalRuntime";

import {
  programs,
  bloodBinaryPath,
  probeOptions,
  verifyProgram,
  verifyProgramSignatures,
} from "./bloodPrograms";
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

function present(file: string) {
  return (
    lstatSync(file).isFile() && lstatSync(join(dirname(dirname(file)), "manifest.json")).isFile()
  );
}

// The default Rust launch checks presence without executing unselected helpers.
export function installed(resources: string): boolean {
  if (!isAbsolute(resources)) return false;
  const root = resolve(resources);
  try {
    return lstatSync(root).isDirectory() && localFiles(root).every(present);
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
      path?.replaceAll("/", sep) === bloodBinaryPath(resources, slot, platform, arch) &&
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
      bloodBinaryPath(resources, slot, process.platform, process.arch),
    ),
    ...programs.map((slot) => bloodBinaryPath(resources, slot)),
  ];
}

export interface BloodPlan {
  paths?: Paths;
  status?: ExperimentalRuntime;
  failure?: NonNullable<ExperimentalRuntime["fallbackReason"]>;
}

function probeFailure(error: unknown): "missing" | "timeout" | "invalid" {
  const info = error as NodeJS.ErrnoException & { killed?: boolean };
  if (info?.code === "ENOENT") return "missing";
  return info?.code === "ETIMEDOUT" || info?.killed ? "timeout" : "invalid";
}

async function nativePlan(hostd: string, root: string) {
  const { stdout } = await run(hostd, ["--helper-plan-v1", root], probeOptions());
  return replySchema.parse(JSON.parse(stdout));
}

export async function verifiedBloodPlan(hostd: string, resources: string): Promise<BloodPlan> {
  if (!isAbsolute(resources)) return { failure: "invalid" };
  const root = resolve(resources);
  try {
    if (!lstatSync(root).isDirectory()) return { failure: "invalid" };
    const files = localFiles(root);
    if (!files.every(present)) return { failure: "invalid" };
    await verifyProgramSignatures(files);
    // Join all bounded probes even when one fails, before admitting a fallback.
    const [native, extra] = await Promise.all([
      nativePlan(hostd, root).catch((error: unknown) => ({ failure: probeFailure(error) })),
      Promise.allSettled(programs.map((slot) => verifyProgram(root, slot))),
    ]);
    if ("failure" in native) return native;
    const { status, paths } = native;
    if (
      status.activeBackend !== "blood" ||
      !status.available ||
      !completeSet(native, root, process.platform)
    )
      return { status, failure: status.fallbackReason ?? "invalid" };
    const helpers = [...status.helpers];
    const verified: Paths = { ...paths };
    for (const [index, result] of extra.entries()) {
      const slot = programs[index]!;
      if (result.status === "rejected")
        return { failure: probeFailure(result.reason), status: { ...status, failedHelper: slot } };
      verified[slot] = bloodBinaryPath(root, slot);
      helpers.push(result.value);
    }
    return { paths: verified, status: { ...status, helpers } };
  } catch (error) {
    return { failure: probeFailure(error) };
  }
}

const hostOverrides = {
  PORACODE_EXECD_PATH: "execd",
  PORACODE_EXECD_BIN: "execd",
  PORACODE_CREDSTORE_BIN: "credstore",
  PORACODE_MCP_RELAY_BIN: "mcp-relay",
  PORACODE_GIT_HELPER_BIN: "git-helper",
  PORACODE_USAGE_SCANNER_BIN: "usage-scanner",
  PORACODE_RELAY_BIN: "relay",
} as const;
const cliOverrides = {
  PORACODE_HOSTD_BIN: "hostd",
  PORACODE_HOSTDB_WRITER_BIN: "hostdb-writer",
  PORACODE_COMPUTER_USE_HELPER_BIN: "computer-use",
  PORACODE_CLI_BIN: "cli",
  PORACODE_HOOK_BIN: "hook",
  PORACODE_CHROME_NATIVE_HOST_BIN: "chrome-native-host",
} as const;

// Spreading process.env loses Windows' case-insensitive lookup.
function launchValue(env: NodeJS.ProcessEnv, name: string) {
  const key = Object.keys(env).find(
    (candidate) => candidate.toUpperCase() === name && env[candidate] !== undefined,
  );
  return env[name] ?? (key ? env[key] : undefined);
}

// Node sorts environment keys on Windows and keeps the first spelling.
// CLI discovery overrides must never reach hostd's terminal descendants.
export function applyBloodPlanEnv(
  env: NodeJS.ProcessEnv,
  target: "host" | "cli",
  resources: string | undefined,
  plan: BloodPlan | undefined,
  desktop?: { requested: HelperBackend; override: boolean },
) {
  const service = launchValue(env, "PORACODE_PINNED_SERVICE_V2");
  const pinned = service === "1";
  const backend = launchValue(env, "PORACODE_HELPER_BACKEND");
  let forced = backend;
  if (desktop) forced = desktop.override ? desktop.requested : undefined;
  if (pinned) forced = "rust";
  const pin = !!plan || forced === "rust" || forced === "blood" || backend === "rust";
  for (const key of Object.keys(env)) {
    const name = key.toUpperCase();
    const cliPath =
      Object.hasOwn(cliOverrides, name) || name === "PORACODE_COMPUTER_USE_HELPER_ROOT";
    const helperPath = cliPath || Object.hasOwn(hostOverrides, name);
    if (
      [
        "PORACODE_PINNED_SERVICE_V2",
        "PORACODE_HELPER_FALLBACK",
        "PORACODE_HELPER_RESOURCES",
        "PORACODE_DESKTOP_HELPER_BACKEND",
        "PORACODE_HELPER_BACKEND",
      ].includes(name) ||
      (target === "host" && cliPath) ||
      (helperPath && (pin || isBloodHelperPath(env[key])))
    )
      delete env[key];
  }
  if (service !== undefined) env.PORACODE_PINNED_SERVICE_V2 = service;
  if (forced === "rust" || forced === "blood") env.PORACODE_HELPER_BACKEND = forced;
  if (desktop) env.PORACODE_DESKTOP_HELPER_BACKEND = pinned ? "rust" : desktop.requested;
  if (resources && (pin || desktop)) env.PORACODE_HELPER_RESOURCES = resources;
  if (forced === "rust") return;
  if (plan?.failure) env.PORACODE_HELPER_FALLBACK = plan.failure;
  const paths = plan?.paths;
  if (!paths) return;
  const overrides = target === "cli" ? { ...hostOverrides, ...cliOverrides } : hostOverrides;
  for (const [key, slot] of Object.entries(overrides)) if (paths[slot]) env[key] = paths[slot];
  if (paths["computer-use"])
    env.PORACODE_COMPUTER_USE_HELPER_ROOT = dirname(dirname(paths["computer-use"]));
}

export function bloodRequested(root: string) {
  if (process.env.PORACODE_PINNED_SERVICE_V2 === "1") return false;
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
