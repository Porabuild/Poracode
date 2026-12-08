import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  sshRuntimeManifestFileName,
  SSH_RUNTIME_MANIFEST_VERSION,
  type SshRuntimeEntryName,
} from "@/shared/sshRuntimeManifest";
import { RUNTIME_BUILD_SOURCE_HASH } from "@/shared/runtimeBuildIdentity";
import {
  execdResource,
  ptyJobOwnerResource,
  runtimeResourceIdentity,
} from "@/shared/runtimeResourceInventory";
import { ensureSshRuntimeBundle } from "./runtimeBundle";
import { ensureSshRuntimeBundleAsync, resetSshRuntimeBundleAsyncCache } from "./runtimeBundleAsync";
import { manifestPath as bundleManifestPath } from "./runtimeBundleShared";
import {
  SSH_RUNTIME_ARCHIVE_MANIFEST_FILE,
  SSH_RUNTIME_ARCHIVE_MANIFEST_VERSION,
} from "./runtimeArchive";

vi.mock("@/shared/runtimeBuildIdentity", () => ({ RUNTIME_BUILD_SOURCE_HASH: "d".repeat(64) }));

const tempDirs: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  resetSshRuntimeBundleAsyncCache();
  for (const directory of tempDirs.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

const runtimeDependencies = ["better-sqlite3", "node-pty", "ws", "yaml"] as const;

function writeRuntimeManifest(
  mainBundleDir: string,
  entry: SshRuntimeEntryName,
  files: readonly string[],
): void {
  writeFileSync(
    join(mainBundleDir, sshRuntimeManifestFileName(entry)),
    `${JSON.stringify({
      version: SSH_RUNTIME_MANIFEST_VERSION,
      entry,
      sourceHash: RUNTIME_BUILD_SOURCE_HASH,
      captureProtocolVersion: 1,
      settingsServiceVersion: 0,
      resources: [],
      files: files.map((path) => {
        const bytes = readFileSync(join(mainBundleDir, path));
        return {
          path,
          format: path.endsWith(".mjs") ? "module" : "commonjs",
          bytes: bytes.length,
          sha256: createHash("sha256").update(bytes).digest("hex"),
        };
      }),
      dependencies: runtimeDependencies,
    })}\n`,
    "utf8",
  );
}

function createRuntimeFixture(): {
  readonly root: string;
  readonly mainBundleDir: string;
  readonly agentPluginsDir: string;
  readonly wslHelpersDir: string;
  readonly cacheDir: string;
} {
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), "poracode-ssh-async-bundle-"));
  tempDirs.push(root);
  const mainBundleDir = join(root, "main");
  const agentPluginsDir = join(root, "agent-plugins");
  const wslHelpersDir = join(root, "wsl-helpers");
  const cacheDir = join(root, "cache");
  mkdirSync(mainBundleDir, { recursive: true });
  mkdirSync(agentPluginsDir, { recursive: true });
  mkdirSync(wslHelpersDir, { recursive: true });
  writeFileSync(join(mainBundleDir, "server.cjs"), "server", "utf8");
  writeFileSync(join(mainBundleDir, "supervisor.cjs"), "supervisor", "utf8");
  writeFileSync(join(mainBundleDir, "claudeSdkProbeWorker.mjs"), "worker", "utf8");
  writeFileSync(join(mainBundleDir, "cursorSdkWorker.mjs"), "worker", "utf8");
  writeRuntimeManifest(mainBundleDir, "server", ["server.cjs"]);
  writeRuntimeManifest(mainBundleDir, "supervisor", ["supervisor.cjs"]);
  writeRuntimeManifest(mainBundleDir, "claudeSdkProbeWorker", ["claudeSdkProbeWorker.mjs"]);
  writeRuntimeManifest(mainBundleDir, "cursorSdkWorker", ["cursorSdkWorker.mjs"]);
  writeFileSync(join(agentPluginsDir, "plugin.json"), "{}", "utf8");
  writeFileSync(join(wslHelpersDir, "bridge.mjs"), "", "utf8");
  return { root, mainBundleDir, agentPluginsDir, wslHelpersDir, cacheDir };
}

function sha256(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function stageDirectories(cacheDir: string): string[] {
  try {
    return readdirSync(cacheDir).filter((name) => name.startsWith("stage-"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

function tarEntries(archivePath: string): string[] {
  const tar = process.platform === "win32" ? "tar.exe" : "tar";
  // Relative name from the archive's directory, as the builder does: GNU tar on
  // Windows reads an absolute `C:\…` path as an rsh `host:file` spec.
  return execFileSync(tar, ["-tzf", basename(archivePath)], {
    cwd: dirname(archivePath),
    encoding: "utf8",
  })
    .split(/\r?\n/g)
    .filter(Boolean)
    .sort();
}

/**
 * POSIX sh tar stand-in: the first invocation writes a partial archive and
 * exits 1 like a tar killed mid-write, later invocations run the real tar.
 * Returns the script path to pass as `tarCommand`.
 */
function writeOneShotFailingTar(root: string): string {
  const scriptPath = join(root, "one-shot-failing-tar");
  const markerPath = join(root, "one-shot-failing-tar-ran");
  writeFileSync(
    scriptPath,
    `#!/bin/sh
archive=""
previous=""
for argument in "$@"; do
  if [ "$previous" = "-czf" ]; then archive="$argument"; fi
  previous="$argument"
done
if [ ! -e ${JSON.stringify(markerPath)} ]; then
  touch ${JSON.stringify(markerPath)}
  printf "partial" > "$archive"
  exit 1
fi
exec tar "$@"
`,
    "utf8",
  );
  chmodSync(scriptPath, 0o755);
  return scriptPath;
}

describe("asynchronous SSH runtime bundle", () => {
  it("keeps old manifests free of execd, and verifies declared targets before cache reuse", async () => {
    const fixture = createRuntimeFixture();
    const root = join(fixture.root, "execd");
    mkdirSync(root);
    writeFileSync(join(root, "partial"), "not declared by the old build");
    const oldSync = ensureSshRuntimeBundle(fixture);
    const oldAsync = await ensureSshRuntimeBundleAsync({
      ...fixture,
      cacheDir: join(fixture.root, "old-async-cache"),
    });
    expect(tarEntries(oldSync.archivePath).some((entry) => entry.startsWith("./execd/"))).toBe(
      false,
    );
    expect(tarEntries(oldAsync.archivePath).some((entry) => entry.startsWith("./execd/"))).toBe(
      false,
    );
    expect(
      tarEntries(oldSync.archivePath).some((entry) => entry.startsWith("./pty-job-owner/")),
    ).toBe(false);
    expect(
      tarEntries(oldAsync.archivePath).some((entry) => entry.startsWith("./pty-job-owner/")),
    ).toBe(false);
    rmSync(join(root, "partial"));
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
      mkdirSync(join(root, target));
      const relativePath = `${target}/execd-v1.exe`;
      writeFileSync(join(root, relativePath), bytes);
      targets[target] = {
        relativePath,
        bytes: bytes.length,
        sha256: createHash("sha256").update(bytes).digest("hex"),
      };
    }
    writeFileSync(
      join(root, "manifest.json"),
      JSON.stringify({
        formatVersion: 1,
        protocolVersion: 3,
        helperVersion: "0.3.0",
        sourceSha256: "a".repeat(64),
        targets,
      }),
    );
    const identity = runtimeResourceIdentity("execd", execdResource(root).files);
    for (const name of readdirSync(fixture.mainBundleDir).filter((file) =>
      file.endsWith(".ssh-runtime-manifest.json"),
    )) {
      const path = join(fixture.mainBundleDir, name);
      const manifest = JSON.parse(readFileSync(path, "utf8"));
      writeFileSync(path, JSON.stringify({ ...manifest, resources: [identity] }));
    }
    const bundledPluginsDir = join(fixture.root, "plugins");
    mkdirSync(bundledPluginsDir);
    const options = { ...fixture, bundledPluginsDir };
    const asyncOptions = { ...options, cacheDir: join(fixture.root, "execd-async-cache") };
    const sync = ensureSshRuntimeBundle(options);
    const async = await ensureSshRuntimeBundleAsync(asyncOptions);
    expect(async.hash).toBe(sync.hash);
    for (const target of ["win32-x64", "win32-arm64"]) {
      const executable = `./execd/${target}/execd-v1.exe`;
      expect(tarEntries(sync.archivePath)).toContain(executable);
      expect(tarEntries(async.archivePath)).toContain(executable);
    }
    const partial = join(root, "manifest.json.pending");
    writeFileSync(partial, "partial");
    expect(() => ensureSshRuntimeBundle(options)).toThrow("partial execd publication");
    await expect(ensureSshRuntimeBundleAsync(asyncOptions)).rejects.toThrow(
      "partial execd publication",
    );
    rmSync(partial);
    writeFileSync(join(root, "win32-arm64/execd-v1.exe"), "corrupt");
    expect(() => ensureSshRuntimeBundle(options)).toThrow("differs");
    await expect(ensureSshRuntimeBundleAsync(asyncOptions)).rejects.toThrow("differs");
  });

  it("stages the verified native owner identically and refuses changed assets before either cache hit", async () => {
    const fixture = createRuntimeFixture();
    const root = join(fixture.root, "pty-job-owner");
    mkdirSync(join(root, "win32-x64"), { recursive: true });
    const bytes = Buffer.alloc(512);
    bytes.writeUInt16LE(0x5a4d, 0);
    bytes.writeUInt32LE(64, 0x3c);
    bytes.writeUInt32LE(0x00004550, 64);
    bytes.writeUInt16LE(0x8664, 68);
    bytes.writeUInt16LE(240, 84);
    bytes.writeUInt16LE(0x20b, 88);
    bytes.writeUInt16LE(2, 156);
    const executable = join(root, "win32-x64/pty-job-owner-v1.exe");
    writeFileSync(executable, bytes);
    writeFileSync(
      join(root, "manifest.json"),
      JSON.stringify({
        formatVersion: 1,
        protocolVersion: 1,
        helperVersion: "1.0.0",
        sourceSha256: "a".repeat(64),
        targets: {
          "win32-x64": {
            relativePath: "win32-x64/pty-job-owner-v1.exe",
            bytes: bytes.length,
            sha256: createHash("sha256").update(bytes).digest("hex"),
          },
        },
      }),
    );
    const identity = runtimeResourceIdentity("pty-job-owner", ptyJobOwnerResource(root).files);
    for (const name of readdirSync(fixture.mainBundleDir).filter((file) =>
      file.endsWith(".ssh-runtime-manifest.json"),
    )) {
      const path = join(fixture.mainBundleDir, name),
        manifest = JSON.parse(readFileSync(path, "utf8"));
      writeFileSync(path, JSON.stringify({ ...manifest, resources: [identity] }));
    }
    const bundledPluginsDir = join(fixture.root, "plugins");
    mkdirSync(bundledPluginsDir);
    const options = { ...fixture, bundledPluginsDir };
    const sync = ensureSshRuntimeBundle(options);
    const async = await ensureSshRuntimeBundleAsync({
      ...options,
      cacheDir: join(fixture.root, "async-native-cache"),
    });
    expect(async.hash).toBe(sync.hash);
    expect(tarEntries(sync.archivePath)).toContain(
      "./pty-job-owner/win32-x64/pty-job-owner-v1.exe",
    );
    writeFileSync(executable, "changed unqualified bytes");
    expect(() => ensureSshRuntimeBundle(options)).toThrow("differs");
    await expect(
      ensureSshRuntimeBundleAsync({
        ...options,
        cacheDir: join(fixture.root, "async-native-cache"),
      }),
    ).rejects.toThrow("differs");
  });

  it("refuses future resource discriminators before cache or staging effects", async () => {
    const fixture = createRuntimeFixture();
    const path = join(fixture.mainBundleDir, "supervisor.ssh-runtime-manifest.json");
    const manifest = JSON.parse(readFileSync(path, "utf8"));
    writeFileSync(
      path,
      JSON.stringify({
        ...manifest,
        resources: [{ kind: "future-native-owner", sha256: "a".repeat(64) }],
      }),
    );
    expect(() => ensureSshRuntimeBundle(fixture)).toThrow("manifest is missing or invalid");
    await expect(ensureSshRuntimeBundleAsync(fixture)).rejects.toThrow(
      "manifest is missing or invalid",
    );
    expect(existsSync(fixture.cacheDir)).toBe(false);
  });
  it("stages the same content-addressed archive as the synchronous builder", async () => {
    const fixture = createRuntimeFixture();
    const syncBundle = ensureSshRuntimeBundle(fixture);
    const asyncBundle = await ensureSshRuntimeBundleAsync({
      ...fixture,
      cacheDir: join(fixture.root, "async-cache"),
    });

    expect(asyncBundle.source).toBe("staged");
    expect(asyncBundle.hash).toBe(syncBundle.hash);
    // gzip bytes carry timestamps; the content-addressed directory hash and
    // the captured entry set are the parity contract.
    expect(tarEntries(asyncBundle.archivePath)).toEqual(tarEntries(syncBundle.archivePath));
  });

  it("rejects an Electron-bound standalone helper bundle", async () => {
    const fixture = createRuntimeFixture();
    writeFileSync(join(fixture.mainBundleDir, "server.cjs"), 'require("electron");', "utf8");
    await expect(ensureSshRuntimeBundleAsync(fixture)).rejects.toThrow(
      "Poracode Helper cannot include Electron",
    );
  });

  it("cancels staging and removes the temporary stage", async () => {
    const fixture = createRuntimeFixture();
    const controller = new AbortController();
    const pending = ensureSshRuntimeBundleAsync({ ...fixture, signal: controller.signal });
    controller.abort();
    await expect(pending).rejects.toSatisfy(
      (error: unknown) => error instanceof Error && error.name === "AbortError",
    );
    expect(stageDirectories(fixture.cacheDir)).toEqual([]);
  });

  it("refuses a pre-aborted build before any work", async () => {
    const fixture = createRuntimeFixture();
    const controller = new AbortController();
    controller.abort();
    await expect(
      ensureSshRuntimeBundleAsync({ ...fixture, signal: controller.signal }),
    ).rejects.toSatisfy((error: unknown) => error instanceof Error && error.name === "AbortError");
  });

  it("reuses the in-memory staged bundle without re-reading sources", async () => {
    const fixture = createRuntimeFixture();
    const first = await ensureSshRuntimeBundleAsync(fixture);
    // A rebuild would stage an empty wsl-helpers/ and hash differently, so an
    // identical result proves the repeat call hit the memory cache before the
    // signature check or any source read.
    rmSync(fixture.wslHelpersDir, { recursive: true, force: true });

    const second = await ensureSshRuntimeBundleAsync(fixture);

    expect(second).toEqual(first);
    expect(existsSync(first.archivePath)).toBe(true);
  });

  it("rebuilds the staged archive when a source changes after restart", async () => {
    const fixture = createRuntimeFixture();
    const first = await ensureSshRuntimeBundleAsync(fixture);
    writeFileSync(join(fixture.wslHelpersDir, "bridge.mjs"), "changed", "utf8");
    resetSshRuntimeBundleAsyncCache();

    const rebuilt = await ensureSshRuntimeBundleAsync(fixture);

    expect(rebuilt.source).toBe("staged");
    expect(rebuilt.hash).toMatch(/^[a-f0-9]{64}$/u);
    expect(rebuilt.hash).not.toBe(first.hash);
    expect(existsSync(rebuilt.archivePath)).toBe(true);
    const manifest = JSON.parse(readFileSync(bundleManifestPath(fixture.cacheDir), "utf8")) as {
      hash?: unknown;
    };
    expect(manifest.hash).toBe(rebuilt.hash);
  });

  describe.skipIf(process.platform === "win32")("after a tar failure", () => {
    it("a partial archive left by a failed tar on retry (today: accepted as the bundle)", async () => {
      const fixture = createRuntimeFixture();
      const tarCommand = writeOneShotFailingTar(fixture.root);
      const attempt = () => ensureSshRuntimeBundleAsync({ ...fixture, tarCommand });

      await expect(attempt()).rejects.toThrow("tar exited with code 1");
      const result = await attempt();

      expect(result.source).toBe("staged");
      expect(readFileSync(result.archivePath, "utf8")).toBe("partial");
    });

    // oxlint-disable-next-line vitest/no-disabled-tests -- red test for a reported bug; unskip when stageBundle drops a partial archive after createArchive fails
    it.skip("a partial archive left by a failed tar on retry (bug: should be rebuilt instead of accepted)", async () => {
      const fixture = createRuntimeFixture();
      const tarCommand = writeOneShotFailingTar(fixture.root);
      const attempt = () => ensureSshRuntimeBundleAsync({ ...fixture, tarCommand });

      await expect(attempt()).rejects.toThrow("tar exited with code 1");
      const result = await attempt();

      expect(result.source).toBe("staged");
      expect(
        tarEntries(result.archivePath).some((name) =>
          name.endsWith("supervisor.ssh-runtime-manifest.json"),
        ),
      ).toBe(true);
    });
  });
});

describe("preassembled SSH runtime archive", () => {
  function writePreassembledArchive(fixture: ReturnType<typeof createRuntimeFixture>) {
    const bundle = ensureSshRuntimeBundle(fixture);
    const archiveDir = join(fixture.root, "ssh-runtime-archive");
    mkdirSync(archiveDir, { recursive: true });
    const archiveName = "runtime.tar.gz";
    copyFileSync(bundle.archivePath, join(archiveDir, archiveName));
    const manifest = {
      formatVersion: SSH_RUNTIME_ARCHIVE_MANIFEST_VERSION,
      archive: archiveName,
      hash: bundle.hash,
      archiveSha256: sha256(join(archiveDir, archiveName)),
      sourceHash: RUNTIME_BUILD_SOURCE_HASH,
    };
    writeFileSync(
      join(archiveDir, SSH_RUNTIME_ARCHIVE_MANIFEST_FILE),
      `${JSON.stringify(manifest, null, 2)}\n`,
      "utf8",
    );
    return { archiveDir, archivePath: join(archiveDir, archiveName), bundle };
  }

  it("prefers the immutable release archive without staging anything", async () => {
    const fixture = createRuntimeFixture();
    const preassembled = writePreassembledArchive(fixture);
    const cacheDir = join(fixture.root, "unused-cache");

    const result = await ensureSshRuntimeBundleAsync({
      ...fixture,
      cacheDir,
      preassembledArchiveDir: preassembled.archiveDir,
    });

    expect(result).toMatchObject({
      source: "preassembled",
      hash: preassembled.bundle.hash,
      archivePath: preassembled.archivePath,
    });
    expect(stageDirectories(cacheDir)).toEqual([]);
  });

  it("falls back to worker staging for an archive built from other sources", async () => {
    const fixture = createRuntimeFixture();
    const preassembled = writePreassembledArchive(fixture);
    const manifestPath = join(preassembled.archiveDir, SSH_RUNTIME_ARCHIVE_MANIFEST_FILE);
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
    writeFileSync(
      manifestPath,
      `${JSON.stringify({ ...manifest, sourceHash: "e".repeat(64) })}\n`,
      "utf8",
    );

    const result = await ensureSshRuntimeBundleAsync({
      ...fixture,
      preassembledArchiveDir: preassembled.archiveDir,
    });

    expect(result.source).toBe("staged");
    expect(result.hash).toBe(preassembled.bundle.hash);
  });

  it("refuses a byte-mismatched archive instead of falling back silently", async () => {
    const fixture = createRuntimeFixture();
    const preassembled = writePreassembledArchive(fixture);
    const archive = readFileSync(preassembled.archivePath);
    archive[archive.length - 1] = (archive[archive.length - 1] ?? 0) ^ 0xff;
    writeFileSync(preassembled.archivePath, archive);

    await expect(
      ensureSshRuntimeBundleAsync({
        ...fixture,
        preassembledArchiveDir: preassembled.archiveDir,
      }),
    ).rejects.toThrow("does not match its manifest");
  });

  it("refuses a missing archive file", async () => {
    const fixture = createRuntimeFixture();
    const preassembled = writePreassembledArchive(fixture);
    rmSync(preassembled.archivePath);

    await expect(
      ensureSshRuntimeBundleAsync({
        ...fixture,
        preassembledArchiveDir: preassembled.archiveDir,
      }),
    ).rejects.toThrow("missing its archive file");
  });

  it("refuses an unknown archive manifest generation", async () => {
    const fixture = createRuntimeFixture();
    const preassembled = writePreassembledArchive(fixture);
    const manifestPath = join(preassembled.archiveDir, SSH_RUNTIME_ARCHIVE_MANIFEST_FILE);
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
    writeFileSync(manifestPath, `${JSON.stringify({ ...manifest, formatVersion: 99 })}\n`, "utf8");

    await expect(
      ensureSshRuntimeBundleAsync({
        ...fixture,
        preassembledArchiveDir: preassembled.archiveDir,
      }),
    ).rejects.toThrow(/invalid input/i);
  });

  it("treats an absent archive directory as a development checkout", async () => {
    const fixture = createRuntimeFixture();
    const result = await ensureSshRuntimeBundleAsync({
      ...fixture,
      preassembledArchiveDir: join(fixture.root, "not-shipped"),
    });
    expect(result.source).toBe("staged");
  });

  it("keeps the tar archive readable with the declared staged hash", async () => {
    const fixture = createRuntimeFixture();
    const result = await ensureSshRuntimeBundleAsync(fixture);
    expect(
      tarEntries(result.archivePath).some((name) =>
        name.endsWith("supervisor.ssh-runtime-manifest.json"),
      ),
    ).toBe(true);
  });
});
