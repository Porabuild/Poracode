import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join, resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";
import { isBloodHelperPath } from "@/shared/native/launchEnvironment";
import { writeFileAtomic } from "@/shared/atomicFile";
import { CHROME_NATIVE_HOST_NAME } from "@/shared/chromeSidebarProtocol";

/**
 * Per-user Chrome native messaging host that gives the installed extension the
 * running bridges' tokens, so the extension and the bridge can prove the token
 * to each other without a pairing screen (the token never crosses the socket). Chrome only launches the host for extension IDs listed in the
 * manifest's `allowed_origins`, which is the browser-enforced identity proof a
 * WebSocket `Origin` header cannot give.
 *
 * Bridge entries live in a private per-user directory
 * (0700 dir, 0600 token files) shared by every Poracode channel and host. The manifest is
 * refreshed on each production start and never contains secrets.
 */

/** Bump when the bridge-entry or manifest shape changes. */
export const CHROME_NATIVE_HOST_ARTIFACT_VERSION = 1;

/** `1` opts a development run into the shared native host; `0` opts any run out. */
export const CHROME_NATIVE_HOST_ENV = "PORACODE_CHROME_NATIVE_HOST";

/**
 * Whether this run registers the shared per-user native host and publishes its
 * bridge through it. The registration is last-writer-wins for every channel
 * and pins this run's runtime binary, so only production runs (the packaged
 * desktop app, the production CLI) do it by default: a dev, worktree or smoke
 * run would otherwise repoint the installed app's launcher at a binary that
 * disappears with the checkout. Such runs keep the unauthenticated relay only,
 * unless `PORACODE_CHROME_NATIVE_HOST=1` opts them in (a branch-isolated
 * server under test; the next production start re-registers its own runtime).
 */
export function chromeNativeHostEnabled(
  production: boolean,
  env: Readonly<Record<string, string | undefined>>,
): boolean {
  const override = env[CHROME_NATIVE_HOST_ENV]?.trim();
  return override === "1" ? true : override === "0" ? false : production;
}

const MANIFEST_FILE = `${CHROME_NATIVE_HOST_NAME}.json`;
const BRIDGES_DIR = "bridges";
const CHROME_NATIVE_HOST_BINARY = "poracode-chrome-native-host";

const thisDirectory =
  typeof __dirname !== "undefined" ? __dirname : dirname(fileURLToPath(import.meta.url));

/**
 * Staged Rust native host ids. macOS helpers are staged as one universal
 * binary, and the per-arch id is accepted so a hand-staged artifact resolves.
 */
function chromeNativeHostTargetIds(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string[] {
  return platform === "darwin" ? ["darwin-universal", `darwin-${arch}`] : [`${platform}-${arch}`];
}

function chromeNativeHostExecutableName(platform: NodeJS.Platform = process.platform): string {
  return platform === "win32" ? `${CHROME_NATIVE_HOST_BINARY}.exe` : CHROME_NATIVE_HOST_BINARY;
}

function chromeNativeHostInstallRoots(): string[] {
  return ["..", "../..", "../../../..", "../../../../.."].map((relative) =>
    resolvePath(thisDirectory, relative),
  );
}

function chromeNativeHostBinaryCandidates(): string[] {
  const executable = chromeNativeHostExecutableName();
  const targets = chromeNativeHostTargetIds();
  const candidates: string[] = [];
  // Packaged Electron layout: extraResources land under <resourcesPath>.
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  if (resourcesPath) {
    for (const id of targets) {
      candidates.push(join(resourcesPath, "chrome-native-host", id, executable));
    }
  }
  for (const root of chromeNativeHostInstallRoots()) {
    for (const id of targets) {
      candidates.push(join(root, "resources", "chrome-native-host", id, executable));
    }
  }
  const source = chromeNativeHostInstallRoots().find((root) =>
    existsSync(join(root, "native", "chrome-native-host", "Cargo.toml")),
  );
  if (source) candidates.push(join(source, "native", "target", "debug", executable));
  return candidates;
}

/**
 * Resolve the staged Rust native host without running cargo.
 * An ordinary developer override wins. A missing override returns `undefined`.
 * Only an explicit registration can select a staged Blood host.
 */
export function tryResolveChromeNativeHostBinary(): string | undefined {
  const override = process.env.PORACODE_CHROME_NATIVE_HOST_BIN?.trim();
  if (override && !isBloodHelperPath(override)) return existsSync(override) ? override : undefined;
  for (const candidate of chromeNativeHostBinaryCandidates()) {
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

export function chromeNativeHostDir(homeDir: string): string {
  return join(homeDir, ".poracode-chrome-bridge");
}

function ensurePrivateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  // mkdir's mode only applies on creation; tighten a pre-existing directory too.
  if (process.platform !== "win32") chmodSync(dir, 0o700);
}

/** Atomic write; the temp file is created with `mode`, so the content is never wider. */
export function writePrivateFile(path: string, body: string, mode = 0o600): void {
  writeFileAtomic(path, body, { encoding: "utf8", mode, exactMode: true });
}

function writeIfChanged(path: string, body: string, mode: number): void {
  try {
    if (readFileSync(path, "utf8") === body) {
      if (process.platform !== "win32") chmodSync(path, mode);
      return;
    }
  } catch {}
  writePrivateFile(path, body, mode);
}

export interface ChromeBridgeEntry {
  port: number;
  token: string;
}

/**
 * Publish one running bridge's `{ port, token }` for the native host. The file
 * name is derived from the owning profile so restarts overwrite their own
 * entry and channels never collide. Returns the entry path.
 */
export function writeChromeBridgeEntry(
  hostDir: string,
  ownerKey: string,
  entry: ChromeBridgeEntry,
): string {
  ensurePrivateDir(hostDir);
  const bridgesDir = join(hostDir, BRIDGES_DIR);
  ensurePrivateDir(bridgesDir);
  const name = createHash("sha256").update(ownerKey).digest("hex").slice(0, 24);
  const path = join(bridgesDir, `${name}.json`);
  writePrivateFile(
    path,
    `${JSON.stringify({
      version: CHROME_NATIVE_HOST_ARTIFACT_VERSION,
      port: entry.port,
      token: entry.token,
      pid: process.pid,
    })}\n`,
    0o600,
  );
  return path;
}

/**
 * Whether `pid` may be one of this user's running bridges. `EPERM` means the
 * pid now belongs to another OS user (typically reused after a reboot), and
 * bridges always run as this user, so it counts as dead. The generated script
 * applies the same rule.
 */
function bridgeProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Delete entries (any artifact version) whose owning process is gone, so
 * killed or crashed runs do not accumulate. Live and unreadable entries stay.
 */
export function pruneDeadChromeBridgeEntries(hostDir: string): void {
  const bridgesDir = join(hostDir, BRIDGES_DIR);
  let names: string[];
  try {
    names = readdirSync(bridgesDir).filter((name) => name.endsWith(".json"));
  } catch {
    return;
  }
  for (const name of names) {
    const path = join(bridgesDir, name);
    try {
      const { pid } = JSON.parse(readFileSync(path, "utf8")) as { pid?: unknown };
      if (Number.isInteger(pid) && (pid as number) > 0 && !bridgeProcessAlive(pid as number))
        rmSync(path, { force: true });
    } catch {}
  }
}

/** Remove the entry only while it still holds this bridge's token. */
export function removeChromeBridgeEntry(path: string, token: string): void {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as { token?: unknown };
    if (parsed.token === token) rmSync(path, { force: true });
  } catch {}
}

export function renderChromeNativeHostManifest(
  launcherPath: string,
  extensionIds: readonly string[],
): string {
  return `${JSON.stringify(
    {
      name: CHROME_NATIVE_HOST_NAME,
      description: "Poracode browser bridge",
      path: launcherPath,
      type: "stdio",
      allowed_origins: extensionIds.map((id) => `chrome-extension://${id}/`),
    },
    null,
    2,
  )}\n`;
}

const MAC_BROWSER_DIRS = [
  "Google/Chrome",
  "Google/Chrome Beta",
  "Google/Chrome Dev",
  "Google/Chrome Canary",
  "Chromium",
  "Microsoft Edge",
  "Microsoft Edge Beta",
  "Microsoft Edge Dev",
  "BraveSoftware/Brave-Browser",
  "Vivaldi",
  "Arc/User Data",
];
const LINUX_BROWSER_DIRS = [
  "google-chrome",
  "google-chrome-beta",
  "google-chrome-unstable",
  "chromium",
  "microsoft-edge",
  "microsoft-edge-beta",
  "microsoft-edge-dev",
  "BraveSoftware/Brave-Browser",
  "vivaldi",
];
const WINDOWS_REGISTRY_ROOTS = [
  "HKCU\\Software\\Google\\Chrome",
  "HKCU\\Software\\Chromium",
  "HKCU\\Software\\Microsoft\\Edge",
  "HKCU\\Software\\BraveSoftware\\Brave-Browser",
];

/** Per-user browser profile roots whose `NativeMessagingHosts` we populate. */
export function chromeBrowserDataDirs(
  platform: NodeJS.Platform,
  homeDir: string,
  env: Readonly<Record<string, string | undefined>>,
): string[] {
  if (platform === "darwin") {
    return MAC_BROWSER_DIRS.map((dir) => join(homeDir, "Library", "Application Support", dir));
  }
  if (platform === "linux" || platform === "freebsd" || platform === "openbsd") {
    const config = env.XDG_CONFIG_HOME?.trim() || join(homeDir, ".config");
    return LINUX_BROWSER_DIRS.map((dir) => join(config, dir));
  }
  return [];
}

export interface RegisterChromeNativeHostOptions {
  hostDir: string;
  homeDir: string;
  platform: NodeJS.Platform;
  env: Readonly<Record<string, string | undefined>>;
  extensionIds: readonly string[];
  /** Verified replacement for the bundled host; a missing file is ignored. */
  binaryPath?: string;
  /** Windows registry writer; defaults to a hidden `reg.exe add`. */
  setRegistryDefault?: (key: string, value: string) => Promise<void>;
}

export interface ChromeNativeHostRegistration {
  manifests: string[];
  registryKeys: string[];
}

function regAdd(key: string, value: string): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(
      "reg.exe",
      ["add", key, "/ve", "/t", "REG_SZ", "/d", value, "/f"],
      { windowsHide: true, timeout: 10_000 },
      (error) => (error ? reject(error) : resolve()),
    );
  });
}

/**
 * Register the installed native executable directly. On macOS and Linux
 * only browsers that already have
 * a profile directory are registered, so this never creates browser state for
 * browsers the user does not have; on Windows the per-user registry keys are
 * written for every supported browser, which creates no browser state.
 */
export async function registerChromeNativeHost(
  options: RegisterChromeNativeHostOptions,
): Promise<ChromeNativeHostRegistration> {
  const { hostDir, platform } = options;
  const selected = options.binaryPath;
  const hostProgramPath =
    selected && existsSync(selected) ? selected : tryResolveChromeNativeHostBinary();
  if (!hostProgramPath)
    throw new Error("poracode-chrome-native-host is required for Chrome registration.");
  ensurePrivateDir(hostDir);
  ensurePrivateDir(join(hostDir, BRIDGES_DIR));
  pruneDeadChromeBridgeEntries(hostDir);
  const manifest = renderChromeNativeHostManifest(hostProgramPath, options.extensionIds);
  const result: ChromeNativeHostRegistration = { manifests: [], registryKeys: [] };

  if (platform === "win32") {
    const manifestPath = join(hostDir, MANIFEST_FILE);
    writeIfChanged(manifestPath, manifest, 0o600);
    result.manifests.push(manifestPath);
    const setDefault = options.setRegistryDefault ?? regAdd;
    for (const root of WINDOWS_REGISTRY_ROOTS) {
      const key = `${root}\\NativeMessagingHosts\\${CHROME_NATIVE_HOST_NAME}`;
      try {
        await setDefault(key, manifestPath);
        result.registryKeys.push(key);
      } catch {}
    }
    return result;
  }

  for (const browserDir of chromeBrowserDataDirs(platform, options.homeDir, options.env)) {
    if (!existsSync(browserDir)) continue;
    const manifestDir = join(browserDir, "NativeMessagingHosts");
    try {
      mkdirSync(manifestDir, { recursive: true });
      const manifestPath = join(manifestDir, MANIFEST_FILE);
      writeIfChanged(manifestPath, manifest, 0o644);
      result.manifests.push(manifestPath);
    } catch {}
  }
  return result;
}
