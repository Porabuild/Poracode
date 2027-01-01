import { launchEnvironment } from "@/shared/native/launchEnvironment";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import {
  accessSync,
  constants,
  createReadStream,
  lstatSync,
  readdirSync,
  readFileSync,
  statSync,
} from "node:fs";
import { join, resolve } from "node:path";
import {
  BLOOD_FRONTEND_MAX_BYTES,
  bloodFrontendBinaryName,
  bloodFrontendCandidateTargets,
  bloodFrontendHelloSchema,
  bloodFrontendManifestSchema,
  isCompatibleBloodFrontendHello,
  type BloodFrontendHello,
} from "@/shared/bloodFrontend";
import type { FrontendFallbackReason } from "@/shared/experimentalRuntime";
import { attachChildProcessTreeCleanup } from "@/shared/processTree";

const MAX_MANIFEST_BYTES = 1024 * 1024;
const MAX_HELLO_STDOUT_BYTES = 64 * 1024;

export type HelloExecFn = (binaryPath: string, timeoutMs: number) => Promise<{ stdout: string }>;

export interface BinaryLocationFailure {
  readonly ok: false;
  readonly reason: FrontendFallbackReason;
  readonly detail: string;
}

export interface BinaryLocationSuccess {
  readonly ok: true;
  readonly binaryPath: string;
  readonly manifestVersion?: string;
}

export type BinaryLocationResult = BinaryLocationFailure | BinaryLocationSuccess;

export type HelloProbeResult =
  | { readonly ok: true; readonly hello: BloodFrontendHello }
  | { readonly ok: false; readonly reason: FrontendFallbackReason; readonly detail: string };

export function errorCode(error: unknown): string | undefined {
  if (!error || typeof error !== "object" || !("code" in error)) return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" || typeof code === "number" ? String(code) : undefined;
}

export function spawnErrorToFallbackReason(error: unknown): FrontendFallbackReason {
  const code = errorCode(error);
  if (code === "ENOENT") return "missing";
  if (code === "EACCES" || code === "EPERM" || code === "ENOEXEC") return "unavailable";
  return "crashed";
}

// A delegated UI (including its --hello probe) gets no parent authority.
// Clear inherited launch flags before adding this generation's exact values.
export function frontendEnvironment(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env = launchEnvironment(source);
  for (const key of Object.keys(env)) {
    if (
      /^PORACODE_(?:HOST_OWNER_LEASE|OWNER_GENERATION|BLOOD_FRONTEND_(?:MANAGED|PROTOCOL_VERSION|START_HIDDEN))$/iu.test(
        key,
      )
    )
      delete env[key];
  }
  return env;
}

export function defaultExecHello(
  binaryPath: string,
  timeoutMs: number,
): Promise<{ stdout: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = execFile(
      binaryPath,
      ["--hello"],
      {
        env: frontendEnvironment(process.env),
        timeout: timeoutMs,
        killSignal: "SIGKILL",
        maxBuffer: MAX_HELLO_STDOUT_BYTES,
        windowsHide: true,
        encoding: "utf8",
      },
      (error, stdout) => {
        if (error) {
          rejectPromise(error);
          return;
        }
        resolvePromise({ stdout });
      },
    );
    attachChildProcessTreeCleanup(child);
  });
}

async function sha256File(filePath: string): Promise<string> {
  return new Promise((resolvePromise, rejectPromise) => {
    const hash = createHash("sha256");
    const stream = createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", rejectPromise);
    stream.on("end", () => resolvePromise(hash.digest("hex")));
  });
}

export function verifyEnvOverrideBinary(rawPath: string): BinaryLocationResult {
  const trimmed = rawPath.trim();
  let lstat: ReturnType<typeof lstatSync>;
  try {
    lstat = lstatSync(trimmed);
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      return {
        ok: false,
        reason: "missing",
        detail: "PORACODE_BLOOD_FRONTEND_BIN target does not exist.",
      };
    }
    return {
      ok: false,
      reason: "invalid",
      detail: "PORACODE_BLOOD_FRONTEND_BIN could not be inspected.",
    };
  }

  let stat: ReturnType<typeof statSync>;
  try {
    stat = lstat.isSymbolicLink() ? statSync(trimmed) : lstat;
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      return {
        ok: false,
        reason: "missing",
        detail: "PORACODE_BLOOD_FRONTEND_BIN symlink target does not exist.",
      };
    }
    return {
      ok: false,
      reason: "invalid",
      detail: "PORACODE_BLOOD_FRONTEND_BIN target could not be inspected.",
    };
  }

  if (!stat.isFile()) {
    return {
      ok: false,
      reason: "invalid",
      detail: "PORACODE_BLOOD_FRONTEND_BIN must point to a regular file.",
    };
  }
  if (stat.size <= 0 || stat.size > BLOOD_FRONTEND_MAX_BYTES) {
    return {
      ok: false,
      reason: "invalid",
      detail: "PORACODE_BLOOD_FRONTEND_BIN file size is out of bounds.",
    };
  }
  return executableError(trimmed) ?? { ok: true, binaryPath: resolve(trimmed) };
}

function executableError(path: string): BinaryLocationFailure | null {
  if (process.platform !== "win32") {
    try {
      accessSync(path, constants.X_OK);
    } catch {
      return {
        ok: false,
        reason: "unavailable",
        detail: "Blood Frontend binary is not executable.",
      };
    }
  }
  return null;
}

function verifyStagedAssets(root: string): BinaryLocationFailure | null {
  const assetsRoot = join(root, "assets");
  let assetsStat: ReturnType<typeof lstatSync>;
  try {
    assetsStat = lstatSync(assetsRoot);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return null;
    return {
      ok: false,
      reason: "invalid",
      detail: "Blood Frontend staged assets directory could not be inspected.",
    };
  }
  if (assetsStat.isSymbolicLink() || !assetsStat.isDirectory()) {
    return {
      ok: false,
      reason: "invalid",
      detail: "Blood Frontend staged assets root must be a regular directory.",
    };
  }

  let entries: string[];
  try {
    entries = readdirSync(assetsRoot, { recursive: true, encoding: "utf8" });
  } catch {
    return {
      ok: false,
      reason: "invalid",
      detail: "Blood Frontend staged assets directory could not be read.",
    };
  }
  for (const entry of entries) {
    let entryStat: ReturnType<typeof lstatSync>;
    try {
      entryStat = lstatSync(join(assetsRoot, entry));
    } catch {
      return {
        ok: false,
        reason: "invalid",
        detail: "Blood Frontend staged asset could not be inspected.",
      };
    }
    if (entryStat.isSymbolicLink()) {
      return {
        ok: false,
        reason: "invalid",
        detail: "Blood Frontend staged assets cannot contain symlinks.",
      };
    }
    if (!entryStat.isDirectory() && !entryStat.isFile()) {
      return {
        ok: false,
        reason: "invalid",
        detail: "Blood Frontend staged assets must contain only regular files and directories.",
      };
    }
  }
  return null;
}

// The desktop can report installation without hashing a large binary,
// walking the asset tree or executing an unselected frontend.
export function inspectStagedBinary(
  resourcesDir: string,
  platform: NodeJS.Platform,
  arch: string,
):
  | BinaryLocationFailure
  | (BinaryLocationSuccess & { root: string; selectedTarget: string; sha256: string }) {
  const root = resolve(resourcesDir, "blood-frontend");
  let rootStat: ReturnType<typeof lstatSync>;
  try {
    rootStat = lstatSync(root);
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      return { ok: false, reason: "missing", detail: "Blood Frontend bundle is not present." };
    }
    return {
      ok: false,
      reason: "invalid",
      detail: "Blood Frontend bundle directory could not be inspected.",
    };
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    return {
      ok: false,
      reason: "invalid",
      detail: "Blood Frontend bundle root must be a regular directory.",
    };
  }

  const manifestPath = join(root, "manifest.json");
  let manifestStat: ReturnType<typeof lstatSync>;
  try {
    manifestStat = lstatSync(manifestPath);
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      return { ok: false, reason: "missing", detail: "Blood Frontend manifest.json is missing." };
    }
    return {
      ok: false,
      reason: "invalid",
      detail: "Blood Frontend manifest.json could not be inspected.",
    };
  }
  if (
    manifestStat.isSymbolicLink() ||
    !manifestStat.isFile() ||
    manifestStat.size <= 0 ||
    manifestStat.size > MAX_MANIFEST_BYTES
  ) {
    return {
      ok: false,
      reason: "invalid",
      detail: "Blood Frontend manifest.json is invalid.",
    };
  }

  let parsedManifestJson: unknown;
  try {
    parsedManifestJson = JSON.parse(readFileSync(manifestPath, "utf8"));
  } catch {
    return {
      ok: false,
      reason: "invalid",
      detail: "Blood Frontend manifest.json is not valid JSON.",
    };
  }

  const manifestResult = bloodFrontendManifestSchema.safeParse(parsedManifestJson);
  if (!manifestResult.success) {
    return {
      ok: false,
      reason: "invalid",
      detail: "Blood Frontend manifest.json failed schema validation.",
    };
  }
  const manifest = manifestResult.data;

  const candidates = bloodFrontendCandidateTargets(platform, arch);
  const selectedTarget = candidates.find((candidate) => manifest.targets.includes(candidate));
  if (!selectedTarget) {
    return {
      ok: false,
      reason: "unavailable",
      detail: `Blood Frontend has no build for ${platform}-${arch}.`,
    };
  }

  const artifact = manifest.artifacts[selectedTarget];
  if (!artifact) {
    return {
      ok: false,
      reason: "invalid",
      detail: `Blood Frontend manifest is missing artifact entry for ${selectedTarget}.`,
    };
  }

  // The v1 schema pins the artifact to exactly this target and filename.
  const segments = [selectedTarget, bloodFrontendBinaryName(platform)];
  const binaryPath = join(root, ...segments);
  // Reject symlinks on every intermediate segment as well as the binary itself.
  let walk = root;
  for (let i = 0; i < segments.length; i++) {
    walk = join(walk, segments[i]!);
    let entryStat: ReturnType<typeof lstatSync>;
    try {
      entryStat = lstatSync(walk);
    } catch (error) {
      if (errorCode(error) === "ENOENT") {
        return {
          ok: false,
          reason: "missing",
          detail: `Blood Frontend binary is missing for ${selectedTarget}.`,
        };
      }
      return {
        ok: false,
        reason: "invalid",
        detail: `Blood Frontend path could not be inspected for ${selectedTarget}.`,
      };
    }
    if (entryStat.isSymbolicLink()) {
      return {
        ok: false,
        reason: "invalid",
        detail: `Blood Frontend staged bundle cannot contain symlinks (${selectedTarget}).`,
      };
    }
    const isLast = i === segments.length - 1;
    if (!isLast && !entryStat.isDirectory()) {
      return {
        ok: false,
        reason: "invalid",
        detail: `Blood Frontend staged directory is invalid for ${selectedTarget}.`,
      };
    }
    if (isLast) {
      if (!entryStat.isFile()) {
        return {
          ok: false,
          reason: "invalid",
          detail: `Blood Frontend binary must be a regular file for ${selectedTarget}.`,
        };
      }
      if (
        entryStat.size <= 0 ||
        entryStat.size > BLOOD_FRONTEND_MAX_BYTES ||
        entryStat.size !== artifact.bytes
      ) {
        return {
          ok: false,
          reason: "invalid",
          detail: `Blood Frontend binary size mismatch for ${selectedTarget}.`,
        };
      }
    }
  }

  const permissionError = executableError(binaryPath);
  if (permissionError) return permissionError;

  return {
    ok: true,
    binaryPath,
    root,
    selectedTarget,
    sha256: artifact.sha256,
    manifestVersion: manifest.frontendVersion,
  };
}

export async function verifyStagedBinary(
  resourcesDir: string,
  platform: NodeJS.Platform,
  arch: string,
): Promise<BinaryLocationResult> {
  const located = inspectStagedBinary(resourcesDir, platform, arch);
  if (!located.ok) return located;
  const { root, selectedTarget, binaryPath, sha256 } = located;
  let actualSha256: string;
  try {
    actualSha256 = await sha256File(binaryPath);
  } catch {
    return {
      ok: false,
      reason: "invalid",
      detail: `Failed to read Blood Frontend binary for ${selectedTarget}.`,
    };
  }
  if (actualSha256 !== sha256) {
    return {
      ok: false,
      reason: "invalid",
      detail: `Blood Frontend binary SHA-256 mismatch for ${selectedTarget}.`,
    };
  }

  const assetsError = verifyStagedAssets(root);
  if (assetsError) {
    return assetsError;
  }

  return {
    ok: true,
    binaryPath,
    ...(located.manifestVersion ? { manifestVersion: located.manifestVersion } : {}),
  };
}

export async function probeBloodFrontendHello(
  binaryPath: string,
  timeoutMs: number,
  platform: NodeJS.Platform,
  arch: string,
  manifestVersion: string | undefined,
  execHello: HelloExecFn,
): Promise<HelloProbeResult> {
  let stdout: string;
  try {
    const result = await execHello(binaryPath, timeoutMs);
    stdout = result.stdout;
  } catch (error) {
    const code = errorCode(error);
    if (code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
      return {
        ok: false,
        reason: "invalid",
        detail: "Blood Frontend --hello output exceeded size limit.",
      };
    }
    const killed = Boolean(
      error &&
      typeof error === "object" &&
      "killed" in error &&
      (error as { killed?: boolean }).killed,
    );
    const signal =
      error && typeof error === "object" && "signal" in error
        ? (error as { signal?: string | null }).signal
        : null;
    if (code === "ETIMEDOUT" || (killed && signal === "SIGKILL")) {
      return {
        ok: false,
        reason: "timeout",
        detail: `Blood Frontend --hello probe timed out after ${timeoutMs}ms.`,
      };
    }
    if (code === "ENOENT") {
      return {
        ok: false,
        reason: "missing",
        detail: "Blood Frontend binary was not found during --hello probe.",
      };
    }
    if (code === "EACCES" || code === "EPERM" || code === "ENOEXEC") {
      return {
        ok: false,
        reason: "unavailable",
        detail: `Blood Frontend binary is not executable (${code}).`,
      };
    }
    return {
      ok: false,
      reason: "invalid",
      detail: "Blood Frontend --hello failed.",
    };
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(stdout.trim());
  } catch {
    return {
      ok: false,
      reason: "invalid",
      detail: "Blood Frontend --hello returned malformed JSON.",
    };
  }

  const parsed = bloodFrontendHelloSchema.safeParse(parsedJson);
  if (!parsed.success) {
    return {
      ok: false,
      reason: "invalid",
      detail: "Blood Frontend --hello metadata failed schema validation.",
    };
  }
  const hello = parsed.data;
  if (!isCompatibleBloodFrontendHello(hello, platform, arch)) {
    return {
      ok: false,
      reason: "unavailable",
      detail: `Blood Frontend targets ${hello.platform}-${hello.arch}, incompatible with ${platform}-${arch}.`,
    };
  }
  if (manifestVersion !== undefined && hello.frontendVersion !== manifestVersion) {
    return {
      ok: false,
      reason: "invalid",
      detail: `Blood Frontend version mismatch (manifest ${manifestVersion}, binary ${hello.frontendVersion}).`,
    };
  }
  return { ok: true, hello };
}
