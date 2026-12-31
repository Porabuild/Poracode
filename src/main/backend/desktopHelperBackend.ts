import { execFile } from "node:child_process";
import { lstatSync } from "node:fs";
import { dirname, isAbsolute, join, sep } from "node:path";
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

// Only used when a Rust selection has no host status. Like native preflight,
// check presence without executing unselected programs.
function installed(resources: string): boolean {
  try {
    return [...everywhere, ...(platformSlots[process.platform] ?? [])].every((slot) => {
      const file = expectedHelper(resources, slot, process.platform, process.arch);
      const dir = dirname(dirname(file));
      return lstatSync(file).isFile() && lstatSync(join(dir, "manifest.json")).isFile();
    });
  } catch {
    return false;
  }
}

/** Frozen for the desktop lifetime. An initialization failure permanently
 * retires this launch's Blood selection, without changing the saved choice. */
export class DesktopHelperBackend {
  private present?: boolean;
  private failure: ExperimentalRuntime["fallbackReason"];
  /** Runs once, when a selection that was in use is given up. */
  onFallback?: () => void;
  constructor(
    readonly resources: string,
    readonly requested: HelperBackend,
    private paths?: Paths,
    reason?: ExperimentalRuntime["fallbackReason"],
    private readonly plan?: ExperimentalRuntime,
  ) {
    this.failure = reason;
  }

  // Some desktop host versions return only persisted settings. Use the
  // launch plan in that case, never the (possibly just edited) preference.
  status(): ExperimentalRuntime {
    return {
      requestedBackend: this.requested,
      activeBackend: this.blood ? "blood" : "rust",
      available: this.plan?.available ?? (this.present ??= this.blood || installed(this.resources)),
      environmentOverride: this.environmentOverride,
      ...(this.plan?.experimentalBuild !== undefined
        ? { experimentalBuild: this.plan.experimentalBuild }
        : {}),
      frontendAvailable: false,
      helpers: this.blood ? (this.plan?.helpers ?? []) : [],
      ...(this.failure ? { fallbackReason: this.failure } : {}),
      ...(this.plan?.failedHelper ? { failedHelper: this.plan.failedHelper } : {}),
    };
  }

  private readonly environmentOverride = ["rust", "blood"].includes(
    process.env.PORACODE_HELPER_BACKEND ?? "",
  );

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
    // A forced Rust launch must ignore stale overrides even when the shell
    // receives that environment after resolving its saved preference.
    return (
      this.requested === "blood" ||
      this.environmentOverride ||
      env.PORACODE_HELPER_BACKEND === "rust"
    );
  }

  fallback(reason: "credentials" | "initialization") {
    if (!this.paths) return;
    this.paths = undefined;
    this.failure = reason;
    this.onFallback?.();
  }

  configure(args: string[], env: NodeJS.ProcessEnv) {
    const pinPaths = this.pinsHelperPaths(env);
    // Node sorts environment keys on Windows and keeps the first spelling.
    for (const key of Object.keys(env)) {
      if (
        [
          "PORACODE_HELPER_BACKEND",
          "PORACODE_HELPER_FALLBACK",
          "PORACODE_DESKTOP_HELPER_BACKEND",
          "PORACODE_HELPER_RESOURCES",
        ].includes(key.toUpperCase())
      )
        delete env[key];
    }
    if (this.environmentOverride) env.PORACODE_HELPER_BACKEND = this.requested;
    env.PORACODE_DESKTOP_HELPER_BACKEND = this.requested;
    env.PORACODE_HELPER_RESOURCES = this.resources;
    if (this.failure) env.PORACODE_HELPER_FALLBACK = this.failure;
    if (pinPaths) {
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
      return new DesktopHelperBackend(resources, "blood", paths, undefined, status);
    }
    return new DesktopHelperBackend(
      resources,
      "blood",
      undefined,
      status.fallbackReason ?? "invalid",
      status,
    );
  } catch {
    return new DesktopHelperBackend(resources, "blood", undefined, "invalid");
  }
}
