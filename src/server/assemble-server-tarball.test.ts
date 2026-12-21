import { createHash } from "node:crypto";
import {
  EXECD_SERVICE_HELPER_VERSION,
  EXECD_SERVICE_PROTOCOL_VERSION,
} from "@/shared/contracts/execd";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  execdResource,
  ptyJobOwnerResource,
  runtimeResourceIdentity,
} from "@/shared/runtimeResourceInventory";
import { SSH_RUNTIME_MANIFEST_VERSION } from "@/shared/sshRuntimeManifest";
import {
  assembleServerTarball,
  assertTargetCoverage,
  stageServiceLaunchers,
  stagePtyJobOwners,
} from "../../scripts/assemble-server-tarball.mjs";
import { readServerArtifactMetadata } from "../../scripts/server-artifact-metadata.mjs";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    if (dirname(realpathSync.native(dir)) !== realpathSync.native(tmpdir()))
      throw new Error("Refusing cleanup outside the owned temporary directory.");
    rmSync(dir, { recursive: true, force: true });
  }
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(realpathSync.native(tmpdir()), prefix));
  dirs.push(dir);
  return dir;
}

function sha(bytes: Buffer | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function writeServerManifest(mainBundleDir: string, dependencies: string[] = []) {
  const bytes = readFileSync(join(mainBundleDir, "server.cjs"));
  writeFileSync(
    join(mainBundleDir, "server.ssh-runtime-manifest.json"),
    JSON.stringify({
      version: SSH_RUNTIME_MANIFEST_VERSION,
      entry: "server",
      sourceHash: "a".repeat(64),
      captureProtocolVersion: 1,
      settingsServiceVersion: 0,
      files: [{ path: "server.cjs", format: "commonjs", bytes: bytes.length, sha256: sha(bytes) }],
      dependencies,
      resources: [],
    }),
  );
}

function writeOverlay(
  overlaySource: string,
  options: {
    targets: string[];
    withSqlite: boolean;
  },
) {
  if (options.withSqlite) {
    mkdirSync(overlaySource, { recursive: true });
    writeFileSync(
      join(overlaySource, "overlay.json"),
      `${JSON.stringify({
        formatVersion: 1,
        hostTarget: options.targets[0],
        targets: options.targets,
      })}\n`,
    );
  }
}

function writeWebFixture(webDir: string) {
  mkdirSync(join(webDir, "assets"), { recursive: true });
  writeFileSync(join(webDir, "index.html"), "<html><body>web</body></html>\n");
  writeFileSync(join(webDir, "assets", "app.js"), "console.log('web');\n");
  writeFileSync(join(webDir, "service-worker.js"), 'const BUILD_VERSION = "web-build-1";\n');
}

/**
 * Minimal complete content for every resource directory production assembly
 * requires. All of these are generated + gitignored in a real checkout, so a
 * clean CI shard has none of them — every assembling test stages its own
 * fixture root and passes it through the `resourceRoot` seam instead of
 * depending on local build state. Optional resources (`skills`, `plugins`)
 * stay absent, which also exercises the optional-resource path.
 */
const REQUIRED_RESOURCE_FILES: Record<string, string[]> = {
  "wsl-helpers": ["cursor-sdk-worker.mjs", "commandcode-mcp-mod.mjs", "pi-mcp-extension.mjs"],
  "agent-plugins": ["claude/plugin.json"],
  "computer-use-helper": ["manifest.json"],
};

function writeResourceFixtures(resourceRoot: string, omit?: string) {
  for (const [name, files] of Object.entries(REQUIRED_RESOURCE_FILES)) {
    if (name === omit) continue;
    for (const file of files) {
      const path = join(resourceRoot, name, file);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, `${name}/${file}\n`);
    }
  }
  for (const [resource, filename] of [
    ["service-launcher", "service-launcher-v1.exe"],
    ["pty-job-owner", "poracode-pty-job-owner.exe"],
    ["execd", "execd-v1.exe"],
  ] as const) {
    if (omit === resource) continue;
    const directory = join(resourceRoot, resource);
    const targets: Record<string, { relativePath: string; bytes: number; sha256: string }> = {};
    for (const [target, machine] of [
      ["win32-x64", 0x8664],
      ["win32-arm64", 0xaa64],
    ] as const) {
      const bytes = Buffer.alloc(512);
      bytes.writeUInt16LE(0x5a4d, 0);
      bytes.writeUInt32LE(64, 0x3c);
      bytes.writeUInt32LE(0x00004550, 64);
      bytes.writeUInt16LE(machine, 68);
      bytes.writeUInt16LE(240, 84);
      bytes.writeUInt16LE(0x20b, 88);
      bytes.writeUInt16LE(2, 156);
      mkdirSync(join(directory, target), { recursive: true });
      const relativePath = `${target}/${filename}`;
      writeFileSync(join(directory, relativePath), bytes);
      targets[target] = { relativePath, bytes: bytes.length, sha256: sha(bytes) };
    }
    writeFileSync(
      join(directory, "manifest.json"),
      JSON.stringify({
        formatVersion: 1,
        protocolVersion: resource === "execd" ? EXECD_SERVICE_PROTOCOL_VERSION : 1,
        helperVersion: resource === "execd" ? EXECD_SERVICE_HELPER_VERSION : "1.0.0",
        sourceSha256: "a".repeat(64),
        targets,
      }),
    );
  }
}

function declareExecd(mainBundleDir: string, resourceRoot: string) {
  const path = join(mainBundleDir, "server.ssh-runtime-manifest.json");
  const manifest = JSON.parse(readFileSync(path, "utf8"));
  const resource = runtimeResourceIdentity(
    "execd",
    execdResource(join(resourceRoot, "execd")).files,
  );
  writeFileSync(
    path,
    JSON.stringify({
      ...manifest,
      resources: [
        ...manifest.resources.filter((item: { kind: string }) => item.kind !== "execd"),
        resource,
      ],
    }),
  );
}

function declarePtyOwner(mainBundleDir: string, resourceRoot: string) {
  const path = join(mainBundleDir, "server.ssh-runtime-manifest.json");
  const manifest = JSON.parse(readFileSync(path, "utf8"));
  const resource = runtimeResourceIdentity(
    "pty-job-owner",
    ptyJobOwnerResource(join(resourceRoot, "pty-job-owner")).files,
  );
  writeFileSync(
    path,
    JSON.stringify({
      ...manifest,
      resources: [
        ...manifest.resources.filter((item: { kind: string }) => item.kind !== "pty-job-owner"),
        resource,
      ],
    }),
  );
}

function declareExecdForWindowsHost(mainBundleDir: string, resourceRoot: string) {
  if (hostTarget().startsWith("win32-")) {
    declarePtyOwner(mainBundleDir, resourceRoot);
    declareExecd(mainBundleDir, resourceRoot);
  }
}

function resourceFixtureDir(prefix: string): string {
  const resourceRoot = tempDir(prefix);
  writeResourceFixtures(resourceRoot);
  return resourceRoot;
}

function fakeNpmRun(_command: string, _args: readonly string[], cwd: string) {
  writeFileSync(
    join(cwd, "package-lock.json"),
    `${JSON.stringify({ name: "poracode-server", version: "1.0.0", lockfileVersion: 3, requires: true, packages: { "": { name: "poracode-server", version: "1.0.0" } } })}\n`,
  );
  return Buffer.from("");
}

function installedVersion(name: string): string {
  return JSON.parse(readFileSync(join(process.cwd(), "node_modules", name, "package.json"), "utf8"))
    .version;
}

/** The host-shaped native overlay target the running machine installs. */
function hostTarget(): string {
  const report = process.report?.getReport?.() as
    | { header?: { glibcVersionRuntime?: string } }
    | undefined;
  return `${
    process.platform === "linux" && !report?.header?.glibcVersionRuntime
      ? "linuxmusl"
      : process.platform
  }-${process.arch}`;
}

// Run tar beside the archive with a relative name: GNU tar (first on PATH in Git
// Bash) reads an absolute `C:\...` operand as a remote `host:path`.
function readTarball(tarballPath: string, mode: string, ...members: string[]): Buffer {
  return execFileSync("tar", [mode, basename(tarballPath), ...members], {
    cwd: dirname(tarballPath),
  });
}

function tarballEntries(tarballPath: string): string[] {
  return readTarball(tarballPath, "-tzf")
    .toString("utf8")
    .split(/\r?\n/u)
    .map((line) => line.replace(/^\.\//u, ""))
    .filter((line) => line.length > 0 && line !== ".");
}

describe("assembleServerTarball (V6 D.2, plan D2/D3)", () => {
  it("requires, stages and records both verified Windows execd targets", () => {
    const outDir = tempDir("poracode-tarball-execd-out-");
    const mainBundleDir = tempDir("poracode-tarball-execd-main-");
    const overlaySource = tempDir("poracode-tarball-execd-overlay-");
    const resourceRoot = resourceFixtureDir("poracode-tarball-execd-resources-");
    const targets = ["win32-x64", "win32-arm64"];
    writeOverlay(overlaySource, { targets, withSqlite: true });
    writeFileSync(join(mainBundleDir, "server.cjs"), "module.exports = {};\n");
    writeServerManifest(mainBundleDir);
    declarePtyOwner(mainBundleDir, resourceRoot);
    const options = {
      outDir,
      mainBundleDir,
      overlaySource,
      resourceRoot,
      webDir: join(outDir, "missing-web"),
      targets,
      apiOnly: true,
      shrinkwrap: false,
      sourceRevision: "test-revision",
    };
    const stage = join(outDir, "poracode-server-stage");
    mkdirSync(stage);
    const sentinel = join(stage, "preserve.txt");
    writeFileSync(sentinel, "previous stage");
    expect(() => assembleServerTarball(options)).toThrow("prepared execd resource");
    expect(readFileSync(sentinel, "utf8")).toBe("previous stage");
    declareExecd(mainBundleDir, resourceRoot);
    const execd = join(resourceRoot, "execd");
    const manifestPath = join(execd, "manifest.json");
    const manifestBytes = readFileSync(manifestPath);
    const manifest = JSON.parse(manifestBytes.toString("utf8"));
    const arm64 = join(execd, "win32-arm64/execd-v1.exe");
    const arm64Bytes = readFileSync(arm64);
    delete manifest.targets["win32-arm64"];
    writeFileSync(manifestPath, JSON.stringify(manifest));
    rmSync(arm64);
    expect(() => assembleServerTarball(options)).toThrow("No staged execd for win32-arm64");
    expect(readFileSync(sentinel, "utf8")).toBe("previous stage");
    writeFileSync(arm64, arm64Bytes);
    writeFileSync(manifestPath, manifestBytes);
    const partial = join(execd, "manifest.json.pending");
    writeFileSync(partial, "partial");
    expect(() => assembleServerTarball(options)).toThrow("partial execd publication");
    expect(readFileSync(sentinel, "utf8")).toBe("previous stage");
    rmSync(partial);
    const executable = join(execd, "win32-arm64/execd-v1.exe");
    const original = readFileSync(executable);
    writeFileSync(executable, "corrupt");
    expect(() => assembleServerTarball(options)).toThrow("differs");
    expect(readFileSync(sentinel, "utf8")).toBe("previous stage");
    writeFileSync(executable, original);

    const unexpected = join(execd, "unexpected.txt");
    writeFileSync(unexpected, "undeclared");
    expect(() => assembleServerTarball(options)).toThrow("undeclared or partial");
    expect(readFileSync(sentinel, "utf8")).toBe("previous stage");
    rmSync(unexpected);

    for (const [resource, filename] of [
      ["pty-job-owner", "poracode-pty-job-owner.exe"],
      ["service-launcher", "service-launcher-v1.exe"],
    ] as const) {
      const target = join(resourceRoot, resource, "win32-arm64", filename);
      const bytes = readFileSync(target);
      writeFileSync(target, "corrupt");
      expect(() => assembleServerTarball(options)).toThrow("differs");
      expect(readFileSync(sentinel, "utf8")).toBe("previous stage");
      writeFileSync(target, bytes);
    }

    const result = assembleServerTarball(options);
    expect(existsSync(join(result.stageDir, "renderer"))).toBe(false);
    const entries = tarballEntries(result.tarballPath);
    const metadata = readServerArtifactMetadata(result.metadataPath);
    for (const path of [
      "resources/execd/manifest.json",
      "resources/execd/win32-x64/execd-v1.exe",
      "resources/execd/win32-arm64/execd-v1.exe",
    ]) {
      expect(entries).toContain(path);
      expect(metadata.files[path]).toMatch(/^[a-f0-9]{64}$/u);
    }
    expect(
      runtimeResourceIdentity(
        "execd",
        execdResource(join(result.stageDir, "resources/execd")).files,
      ),
    ).toEqual(runtimeResourceIdentity("execd", execdResource(execd).files));
  });

  it("stages the complete verified PTY resource without changing its declared identity", () => {
    const root = resourceFixtureDir("poracode-pty-artifact-");
    const destination = tempDir("poracode-pty-stage-");
    const files = stagePtyJobOwners(root, destination, ["win32-x64"]);
    expect(files).toEqual([
      "resources/pty-job-owner/manifest.json",
      "resources/pty-job-owner/win32-arm64/poracode-pty-job-owner.exe",
      "resources/pty-job-owner/win32-x64/poracode-pty-job-owner.exe",
    ]);
    expect(readFileSync(join(destination, "pty-job-owner/manifest.json"))).toEqual(
      readFileSync(join(root, "pty-job-owner/manifest.json")),
    );
  });
  it("preserves unqualified PTY output and refuses before copying anything", () => {
    const root = resourceFixtureDir("poracode-pty-artifact-");
    const partial = join(root, "pty-job-owner/manifest.json.pending");
    writeFileSync(partial, "preserve this partial artifact");
    const destination = tempDir("poracode-pty-stage-");
    expect(() => stagePtyJobOwners(root, destination, ["win32-x64"])).toThrow(
      "undeclared or partial",
    );
    expect(existsSync(join(destination, "pty-job-owner"))).toBe(false);
    expect(readFileSync(partial, "utf8")).toBe("preserve this partial artifact");
  });
  it("requires the exact advertised Windows PTY target without a native fallback", () => {
    const missing = tempDir("poracode-pty-missing-");
    writeResourceFixtures(missing, "pty-job-owner");
    expect(() => stagePtyJobOwners(missing, tempDir("poracode-pty-stage-"), ["win32-x64"])).toThrow(
      "require the prepared",
    );
    expect(stagePtyJobOwners(missing, tempDir("poracode-pty-stage-"), ["linux-x64"])).toEqual([]);
    const root = resourceFixtureDir("poracode-pty-artifact-");
    expect(() => stagePtyJobOwners(root, tempDir("poracode-pty-stage-"), ["win32-ia32"])).toThrow(
      "No staged",
    );
  });
  it("stages only verified native service targets, excluding partial and stale helper outputs", () => {
    const root = resourceFixtureDir("poracode-service-artifact-");
    writeFileSync(join(root, "service-launcher", "partial.exe.pending"), "not qualified");
    const destination = tempDir("poracode-service-stage-");
    const files = stageServiceLaunchers(root, destination, ["win32-x64"]);
    expect(files).toEqual([
      "resources/service-launcher/manifest.json",
      "resources/service-launcher/win32-x64/service-launcher-v1.exe",
    ]);
    const manifest = JSON.parse(
      readFileSync(join(destination, "service-launcher", "manifest.json"), "utf8"),
    );
    expect(Object.keys(manifest.targets)).toEqual(["win32-x64"]);
    expect(existsSync(join(destination, "service-launcher", "partial.exe.pending"))).toBe(false);
    expect(existsSync(join(destination, "service-launcher", "win32-arm64"))).toBe(false);
  });
  it("refuses a missing or tampered Windows helper without falling back to an unrelated native target", () => {
    const root = resourceFixtureDir("poracode-service-artifact-");
    writeFileSync(
      join(root, "service-launcher", "win32-x64", "service-launcher-v1.exe"),
      "changed",
    );
    expect(() =>
      stageServiceLaunchers(root, tempDir("poracode-service-stage-"), ["win32-x64"]),
    ).toThrow("differs");
    expect(() =>
      stageServiceLaunchers(root, tempDir("poracode-service-stage-"), ["win32-ia32"]),
    ).toThrow("No staged");
  });
  it("fails when native-overlay is missing", () => {
    const outDir = tempDir("poracode-tarball-");
    expect(() =>
      assembleServerTarball({
        outDir,
        mainBundleDir: join(outDir, "missing-main"),
        overlaySource: join(outDir, "missing-overlay"),
        shrinkwrap: false,
      }),
    ).toThrow(/native-overlay missing/u);
  });

  it("ships the web client, frozen closure, license and artifact metadata", () => {
    const outDir = tempDir("poracode-tarball-out-");
    const mainBundleDir = tempDir("poracode-tarball-main-");
    const overlaySource = tempDir("poracode-tarball-overlay-");
    const webDir = tempDir("poracode-tarball-web-");
    writeWebFixture(webDir);
    const resourceRoot = resourceFixtureDir("poracode-tarball-resources-");
    mkdirSync(join(resourceRoot, "device-hub", "win32-x64"), { recursive: true });
    writeFileSync(join(resourceRoot, "device-hub", "bootstrap.mjs"), "fixture");
    writeFileSync(join(resourceRoot, "device-hub", "win32-x64", "manifest.json"), "{}");

    const bundleBytes = Buffer.from("module.exports = {};\n");
    writeFileSync(join(mainBundleDir, "server.cjs"), bundleBytes);
    writeServerManifest(mainBundleDir, ["zod"]);
    writeOverlay(overlaySource, { targets: ["linux-x64", "linux-arm64"], withSqlite: true });

    const version = JSON.parse(readFileSync(join(process.cwd(), "package.json"), "utf8")).version;
    const published = join(
      outDir,
      `poracode-server-${version}-${process.platform}-${process.arch}.tar.gz`,
    );
    writeFileSync(published, "previous complete archive");
    const previous = openSync(published, "r");
    const options = {
      outDir,
      mainBundleDir,
      overlaySource,
      webDir,
      resourceRoot,
      targets: ["linux-x64", "linux-arm64"],
      npmRun: fakeNpmRun,
      sourceRevision: "test-revision",
    };
    let result: ReturnType<typeof assembleServerTarball> | undefined;
    let publicationError: unknown;
    let previousBytes: string;
    try {
      result = assembleServerTarball(options);
    } catch (error) {
      publicationError = error;
    } finally {
      previousBytes = readFileSync(previous, "utf8");
      closeSync(previous);
    }
    expect(previousBytes).toBe("previous complete archive");
    expect(String(publicationError ?? "")).toMatch(
      process.platform === "win32" ? /EPERM|EACCES/u : /^$/u,
    );
    result ??= assembleServerTarball(options);

    expect(existsSync(join(result.stageDir, "resources/execd"))).toBe(false);
    expect(existsSync(join(result.stageDir, "resources/device-hub"))).toBe(false);
    expect(existsSync(join(result.stageDir, "resources/pty-job-owner"))).toBe(false);
    expect(existsSync(join(result.stageDir, "resources/wsl-helpers/bridge.mjs"))).toBe(false);
    expect(existsSync(join(result.stageDir, "resources/wsl-helpers/watcher.node"))).toBe(false);

    const shippedOverlay = JSON.parse(
      readFileSync(join(result.stageDir, "native-overlay", "overlay.json"), "utf8"),
    );
    expect(shippedOverlay.targets).toEqual(["linux-x64", "linux-arm64"]);
    expect(readFileSync(join(result.stageDir, "renderer", "index.html"), "utf8")).toContain("web");
    expect(existsSync(join(result.stageDir, "renderer", "assets", "app.js"))).toBe(true);
    expect(existsSync(join(result.stageDir, "LICENSE"))).toBe(true);
    // The injected resource fixtures are staged verbatim at the artifact
    // resource paths (they stand in for the generated trees a developer
    // checkout happens to carry and clean CI does not).
    for (const [name, files] of Object.entries(REQUIRED_RESOURCE_FILES)) {
      for (const file of files) {
        expect(readFileSync(join(result.stageDir, "resources", name, file), "utf8")).toBe(
          `${name}/${file}\n`,
        );
      }
    }
    expect(existsSync(join(result.stageDir, "npm-shrinkwrap.json"))).toBe(true);
    expect(existsSync(join(result.stageDir, "package-lock.json"))).toBe(false);
    const shippedPackage = JSON.parse(readFileSync(join(result.stageDir, "package.json"), "utf8"));
    expect(shippedPackage.dependencies["zod"]).toBe(installedVersion("zod"));
    for (const script of [
      "server-native-overlay.mjs",
      "server-release-install.mjs",
      "server-host-tools.mjs",
      "install-server-prefix.mjs",
    ]) {
      expect(readFileSync(join(result.stageDir, "scripts", script), "utf8")).toBe(
        readFileSync(join(process.cwd(), "scripts", script), "utf8"),
      );
    }
    expect(
      readFileSync(join(result.stageDir, "scripts", "server-native-overlay.mjs"), "utf8"),
    ).toContain("export function applyServerNativeOverlay");
    expect(
      readFileSync(join(result.stageDir, "scripts", "server-release-install.mjs"), "utf8"),
    ).toContain("export function installServerRelease");
    expect(
      readFileSync(join(result.stageDir, "scripts", "install-server-prefix.mjs"), "utf8"),
    ).toContain("export function installServerPrefix");
    // The shipped systemd unit is the repository file at its documented
    // artifact path (docs/STANDALONE_SERVER.md §4.1).
    expect(
      readFileSync(
        join(result.stageDir, "packaging", "systemd", "poracode-server.service"),
        "utf8",
      ),
    ).toBe(readFileSync(join(process.cwd(), "packaging/systemd/poracode-server.service"), "utf8"));
    expect(tarballEntries(result.tarballPath)).toEqual(
      expect.arrayContaining([
        "scripts/install-server-prefix.mjs",
        "scripts/server-release-install.mjs",
        "scripts/server-host-tools.mjs",
        "scripts/server-native-overlay.mjs",
        "packaging/systemd/poracode-server.service",
      ]),
    );
    const dockerfile = readFileSync(join(result.stageDir, "Dockerfile"), "utf8");
    expect(dockerfile).toContain("npm install --omit=dev --ignore-scripts");
    expect(dockerfile).toContain("applyServerNativeOverlay");
    expect(dockerfile).toContain("COPY renderer ./renderer");
    expect(isGzipFile(result.tarballPath)).toBe(true);

    const metadata = readServerArtifactMetadata(result.metadataPath);
    expect(metadata.version).toBe(
      JSON.parse(readFileSync(join(process.cwd(), "package.json"), "utf8")).version,
    );
    expect(metadata.targets).toEqual(["linux-x64", "linux-arm64"]);
    expect(metadata.tarball.sha256).toBe(result.sha256);
    expect(metadata.sourceRevision).toBe("test-revision");
    expect(metadata.webClient).toMatchObject({ present: true, buildVersion: "web-build-1" });
    expect(metadata.runtime.overlayTargets).toEqual({
      serverNative: ["linux-x64", "linux-arm64"],
    });
    for (const shippedPath of [
      "scripts/install-server-prefix.mjs",
      "scripts/server-release-install.mjs",
      "scripts/server-host-tools.mjs",
      "scripts/server-native-overlay.mjs",
      "packaging/systemd/poracode-server.service",
    ]) {
      expect(metadata.files[shippedPath]).toMatch(/^[0-9a-f]{64}$/u);
    }
    // Additive Windows path-length metadata: the deepest staged member.
    expect(typeof metadata.longestMemberPath).toBe("string");
    expect(metadata.longestMemberPath?.length).toBeGreaterThan(0);
    expect(metadata.longestMemberPath).not.toContain("\\");
  });

  it("fails when a required resource directory is missing", () => {
    const mainBundleDir = tempDir("poracode-tarball-resreg-main-");
    const overlaySource = tempDir("poracode-tarball-resreg-overlay-");
    writeFileSync(join(mainBundleDir, "server.cjs"), "module.exports = {};\n");
    writeServerManifest(mainBundleDir);
    writeOverlay(overlaySource, { targets: [hostTarget()], withSqlite: true });
    // Clean-CI regression: the required resource trees are generated and
    // gitignored, so a fresh checkout has none of them. Assembly must refuse
    // to publish an artifact that would silently lack one.
    for (const missing of Object.keys(REQUIRED_RESOURCE_FILES)) {
      const resourceRoot = tempDir(`poracode-tarball-resreg-${missing}-`);
      writeResourceFixtures(resourceRoot, missing);
      declareExecdForWindowsHost(mainBundleDir, resourceRoot);
      expect(() =>
        assembleServerTarball({
          outDir: tempDir("poracode-tarball-resreg-fail-"),
          mainBundleDir,
          overlaySource,
          webDir: join(tempDir("poracode-tarball-resreg-"), "missing-web"),
          apiOnly: true,
          resourceRoot,
          shrinkwrap: false,
          sourceRevision: "test-revision",
        }),
      ).toThrow(new RegExp(`Required resource directory missing.*${missing}`, "u"));
    }
  });

  it("refuses to pack a member that cannot be extracted on Windows", () => {
    const mainBundleDir = tempDir("poracode-tarball-winmember-main-");
    const overlaySource = tempDir("poracode-tarball-winmember-overlay-");
    writeFileSync(join(mainBundleDir, "server.cjs"), "module.exports = {};\n");
    writeServerManifest(mainBundleDir);
    writeOverlay(overlaySource, { targets: [hostTarget()], withSqlite: true });
    const resourceRoot = tempDir("poracode-tarball-winmember-res-");
    writeResourceFixtures(resourceRoot);
    declareExecdForWindowsHost(mainBundleDir, resourceRoot);
    mkdirSync(join(resourceRoot, "skills"), { recursive: true });
    writeFileSync(join(resourceRoot, "skills", "aux.md"), "reserved device name\n");
    expect(() =>
      assembleServerTarball({
        outDir: tempDir("poracode-tarball-winmember-out-"),
        mainBundleDir,
        overlaySource,
        webDir: join(tempDir("poracode-tarball-winmember-"), "missing-web"),
        apiOnly: true,
        resourceRoot,
        shrinkwrap: false,
        sourceRevision: "test-revision",
      }),
    ).toThrow(/not Windows-portable[\s\S]*resources\/skills\/aux\.md/u);
  });

  it("requires every advertised target in the native module", () => {
    const overlaySource = tempDir("poracode-tarball-coverage-");
    writeOverlay(overlaySource, { targets: ["linux-x64"], withSqlite: true });
    expect(() => assertTargetCoverage(overlaySource, ["linux-x64", "linux-arm64"])).toThrow(
      /linux-arm64/u,
    );
    expect(() => assertTargetCoverage(overlaySource, ["linux-x64"])).not.toThrow();
  });

  it("builds an explicit API-only artifact when asked", () => {
    const outDir = tempDir("poracode-tarball-api-");
    const mainBundleDir = tempDir("poracode-tarball-api-main-");
    const overlaySource = tempDir("poracode-tarball-api-overlay-");
    const resourceRoot = resourceFixtureDir("poracode-tarball-api-resources-");
    writeFileSync(join(mainBundleDir, "server.cjs"), "module.exports = {};\n");
    writeServerManifest(mainBundleDir);
    const target = hostTarget();
    writeOverlay(overlaySource, { targets: [target], withSqlite: true });
    declareExecdForWindowsHost(mainBundleDir, resourceRoot);
    const result = assembleServerTarball({
      outDir,
      mainBundleDir,
      overlaySource,
      resourceRoot,
      webDir: join(outDir, "missing-web"),
      apiOnly: true,
      shrinkwrap: false,
      sourceRevision: "test-revision",
    });
    expect(existsSync(join(result.stageDir, "renderer"))).toBe(false);
    const metadata = readServerArtifactMetadata(result.metadataPath);
    expect(metadata.webClient).toEqual({ present: false });
  });

  it("ignores stale non-overlay leftovers and refuses links inside the overlay layout", () => {
    const outDir = tempDir("poracode-tarball-links-");
    const mainBundleDir = tempDir("poracode-tarball-links-main-");
    const overlaySource = tempDir("poracode-tarball-links-overlay-");
    const resourceRoot = resourceFixtureDir("poracode-tarball-links-resources-");
    writeFileSync(join(mainBundleDir, "server.cjs"), "module.exports = {};\n");
    writeServerManifest(mainBundleDir);
    const target = hostTarget();
    writeOverlay(overlaySource, { targets: [target], withSqlite: true });
    declareExecdForWindowsHost(mainBundleDir, resourceRoot);
    // A previous-generation build tree (e.g. dist/server-native/build) may
    // carry node_modules symlinks; it is not part of the overlay layout, so it
    // must not be copied at all.
    mkdirSync(join(overlaySource, "build", "stale"), { recursive: true });
    symlinkSync("/etc/hostname", join(overlaySource, "build", "stale", "link"));
    const result = assembleServerTarball({
      outDir,
      mainBundleDir,
      overlaySource,
      resourceRoot,
      webDir: join(outDir, "missing-web"),
      apiOnly: true,
      shrinkwrap: false,
      sourceRevision: "test-revision",
    });
    expect(existsSync(join(result.stageDir, "native-overlay", "build"))).toBe(false);

    // A link inside the layout the installers consume is a hard failure.
    const realManifest = join(overlaySource, "build", "real-overlay.json");
    writeFileSync(realManifest, readFileSync(join(overlaySource, "overlay.json")));
    rmSync(join(overlaySource, "overlay.json"));
    symlinkSync(realManifest, join(overlaySource, "overlay.json"));
    expect(() =>
      assembleServerTarball({
        outDir: tempDir("poracode-tarball-links-out-"),
        mainBundleDir,
        overlaySource,
        resourceRoot,
        webDir: join(outDir, "missing-web"),
        apiOnly: true,
        shrinkwrap: false,
        sourceRevision: "test-revision",
      }),
    ).toThrow(/symbolic link/u);
  });

  it("ships a self-contained installer closure that installs the artifact outside the checkout", () => {
    const outDir = tempDir("poracode-tarball-closure-out-");
    const mainBundleDir = tempDir("poracode-tarball-closure-main-");
    const overlaySource = tempDir("poracode-tarball-closure-overlay-");
    const resourceRoot = resourceFixtureDir("poracode-tarball-closure-resources-");
    const target = hostTarget();
    writeFileSync(join(mainBundleDir, "server.cjs"), "module.exports = {};\n");
    writeServerManifest(mainBundleDir);
    writeOverlay(overlaySource, {
      targets: [target],
      withSqlite: true,
    });
    declareExecdForWindowsHost(mainBundleDir, resourceRoot);
    const result = assembleServerTarball({
      outDir,
      mainBundleDir,
      overlaySource,
      resourceRoot,
      webDir: join(outDir, "missing-web"),
      apiOnly: true,
      shrinkwrap: false,
      sourceRevision: "test-revision",
    });

    // The documented target-host bootstrap is a bounded extraction of exactly
    // these files from the verified artifact — no checkout, no ancestor
    // node_modules, no install hooks.
    const bootstrap = tempDir("poracode-tarball-bootstrap-");
    mkdirSync(join(bootstrap, "scripts"));
    for (const script of [
      "install-server-prefix.mjs",
      "server-release-install.mjs",
      "server-host-tools.mjs",
      "server-native-overlay.mjs",
    ]) {
      writeFileSync(
        join(bootstrap, "scripts", script),
        readTarball(result.tarballPath, "-xOzf", `./scripts/${script}`),
      );
    }
    const stubBin = tempDir("poracode-tarball-stub-bin-");
    writeFileSync(join(stubBin, "npm"), "#!/bin/sh\nexit 0\n");
    chmodSync(join(stubBin, "npm"), 0o755);
    const prefix = join(tempDir("poracode-tarball-prefix-"), "opt", "poracode");
    const installed = spawnSync(
      process.execPath,
      [
        join(bootstrap, "scripts", "install-server-prefix.mjs"),
        "--tarball",
        result.tarballPath,
        "--prefix",
        prefix,
      ],
      {
        cwd: tempDir("poracode-tarball-empty-cwd-"),
        env: { ...process.env, PATH: `${stubBin}${delimiter}${process.env.PATH ?? ""}` },
        encoding: "utf8",
      },
    );
    if (installed.status !== 0) {
      throw new Error(`shipped installer failed: ${installed.stderr ?? ""}`);
    }
    expect(existsSync(join(prefix, "current", "lib", "server.cjs"))).toBe(true);
    expect(lstatSync(join(prefix, "current")).isSymbolicLink()).toBe(true);
    expect(
      existsSync(join(prefix, "current", "packaging", "systemd", "poracode-server.service")),
    ).toBe(true);
    expect(existsSync(join(prefix, "current", "scripts", "install-server-prefix.mjs"))).toBe(true);
    expect(existsSync(join(prefix, "current", "native-overlay", "overlay.json"))).toBe(true);
  });

  it("refuses an unknown server-artifact metadata generation", () => {
    const dir = tempDir("poracode-tarball-metadata-");
    const path = join(dir, "server-artifact.json");
    writeFileSync(
      path,
      `${JSON.stringify({
        formatVersion: 2,
        kind: "poracode-server-artifact",
        version: "1.8.1",
        targets: ["linux-x64"],
        tarball: { name: "x.tar.gz", sha256: "a".repeat(64), bytes: 1 },
        runtime: { dependencies: {} },
      })}\n`,
    );
    expect(() => readServerArtifactMetadata(path)).toThrow(/unsupported formatVersion/u);
  });
});

function isGzipFile(path: string): boolean {
  return readFileSync(path).subarray(0, 2).toString("latin1") === "\x1f\x8b";
}
