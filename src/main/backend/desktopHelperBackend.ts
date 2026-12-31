import { execFile } from "node:child_process";
import { isAbsolute, join, relative } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import {
  experimentalRuntimeSchema,
  type ExperimentalRuntime,
  type HelperBackend,
} from "@/shared/experimentalRuntime";

const run = promisify(execFile);
const overrides = {
  PORACODE_EXECD_PATH: "execd",
  PORACODE_EXECD_BIN: "execd",
  PORACODE_CREDSTORE_BIN: "credstore",
  PORACODE_MCP_RELAY_BIN: "mcp-relay",
  PORACODE_GIT_HELPER_BIN: "git-helper",
  PORACODE_USAGE_SCANNER_BIN: "usage-scanner",
  PORACODE_RELAY_BIN: "relay",
} as const;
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
type Paths = z.infer<typeof pathsSchema>;

/** Frozen for the desktop lifetime. An initialization failure permanently
 * retires this launch's Blood selection, without changing the saved choice. */
export class DesktopHelperBackend {
  private failure: ExperimentalRuntime["fallbackReason"];
  /** Runs once, when a selection that was in use is given up. */
  onFallback?: () => void;
  constructor(
    readonly resources: string,
    readonly requested: HelperBackend,
    private paths?: Paths,
    reason?: ExperimentalRuntime["fallbackReason"],
  ) {
    this.failure = reason;
  }

  get credstore() {
    return this.paths?.credstore;
  }
  get chromeNativeHost() {
    return this.paths?.["chrome-native-host"];
  }
  /** Resource directory of the job owner, which its caller verifies again. */
  get jobOwnerRoot() {
    return this.paths?.["pty-job-owner"]
      ? join(this.resources, "blood-helpers", "pty-job-owner")
      : undefined;
  }
  get blood() {
    return this.paths !== undefined;
  }

  pinsHelperPaths(env: NodeJS.ProcessEnv = process.env) {
    return this.requested === "blood" || env.PORACODE_HELPER_BACKEND === "rust";
  }

  fallback(reason: "credentials" | "initialization") {
    if (!this.paths) return;
    this.paths = undefined;
    this.failure = reason;
    this.onFallback?.();
  }

  configure(args: string[], env: NodeJS.ProcessEnv) {
    env.PORACODE_DESKTOP_HELPER_BACKEND = this.requested;
    env.PORACODE_HELPER_RESOURCES = this.resources;
    delete env.PORACODE_HELPER_FALLBACK;
    if (this.failure) env.PORACODE_HELPER_FALLBACK = this.failure;
    if (this.pinsHelperPaths(env)) {
      for (const key of Object.keys(env))
        if (Object.hasOwn(overrides, key.toUpperCase())) delete env[key];
    }
    const paths = this.paths;
    if (!paths) return;
    args.push(
      "--execd",
      paths.execd,
      "--credstore",
      paths.credstore,
      "--mcp-relay",
      paths["mcp-relay"],
    );
    for (const [key, slot] of Object.entries(overrides)) env[key] = paths[slot];
  }
}

/** Every program of this system was verified and lies in the Blood bundle. */
export function completeSet(
  { status, paths }: z.infer<typeof replySchema>,
  resources: string,
  platform: NodeJS.Platform,
) {
  const root = join(resources, "blood-helpers");
  return [...everywhere, ...(platformSlots[platform] ?? [])].every((slot) => {
    const path = paths[slot];
    if (!path || !isAbsolute(path)) return false;
    const inside = relative(root, path);
    return (
      !inside.startsWith("..") &&
      !isAbsolute(inside) &&
      status.helpers.some(
        (helper) => helper.helper === `poracode-${slot}` && helper.platform === platform,
      )
    );
  });
}

export async function resolveDesktopHelpers(
  hostd: string,
  resources: string,
  saved: HelperBackend,
): Promise<DesktopHelperBackend> {
  const override = process.env.PORACODE_HELPER_BACKEND;
  const requested = override === "rust" || override === "blood" ? override : saved;
  if (requested !== "blood") return new DesktopHelperBackend(resources, "rust");
  try {
    // Use the same native verifier as standalone startup, before credstore
    // touches the vault. Even a damaged or older verifier can only select Rust.
    const { stdout } = await run(hostd, ["--helper-plan-v1", resources], {
      timeout: 4500,
      killSignal: "SIGKILL",
      maxBuffer: 64 * 1024,
      windowsHide: true,
      encoding: "utf8",
    });
    const reply = replySchema.parse(JSON.parse(stdout));
    const { status, paths } = reply;
    if (
      status.activeBackend === "blood" &&
      status.available &&
      completeSet(reply, resources, process.platform)
    ) {
      return new DesktopHelperBackend(resources, "blood", paths);
    }
    return new DesktopHelperBackend(
      resources,
      "blood",
      undefined,
      status.fallbackReason ?? "invalid",
    );
  } catch {
    return new DesktopHelperBackend(resources, "blood", undefined, "invalid");
  }
}
