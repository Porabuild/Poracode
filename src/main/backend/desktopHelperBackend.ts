import { dirname, join } from "node:path";
import type { ExperimentalRuntime, HelperBackend } from "@/shared/experimentalRuntime";
import {
  configureProgramPaths,
  installed,
  verifiedBloodPlan,
  type Paths,
} from "@/shared/native/bloodPlan";
export { completeSet } from "@/shared/native/bloodPlan";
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
      available:
        this.failure === "invalid" || this.failure === "missing"
          ? false
          : (this.plan?.available ?? (this.present ??= this.blood || installed(this.resources))),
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

  get hostd() {
    return this.paths?.hostd;
  }
  get writer() {
    return this.paths?.["hostdb-writer"];
  }
  get computerUseRoot() {
    const path = this.paths?.["computer-use"];
    return path ? dirname(dirname(path)) : undefined;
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
    const paths = this.paths;
    if (pinPaths) configureProgramPaths(env, paths);
    if (!paths) return;
    if (this.writer) args.push("--hostdb-writer", this.writer);
    args.push(
      "--execd",
      paths.execd,
      "--credstore",
      paths.credstore,
      "--mcp-relay",
      paths["mcp-relay"],
    );
  }
}

export async function resolveDesktopHelpers(
  hostd: string,
  resources: string,
  saved: HelperBackend,
): Promise<DesktopHelperBackend> {
  const override = process.env.PORACODE_HELPER_BACKEND;
  const requested = override === "rust" || override === "blood" ? override : saved;
  if (requested !== "blood") return new DesktopHelperBackend(resources, "rust");
  const plan = await verifiedBloodPlan(hostd, resources);
  return new DesktopHelperBackend(resources, "blood", plan.paths, plan.failure, plan.status);
}
