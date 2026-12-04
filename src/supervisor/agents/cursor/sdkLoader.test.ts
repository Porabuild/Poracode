import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import { loadCursorSdk } from "./sdkLoader";
import {
  classifyCursorSdkRuntimeError,
  cursorSdkPlatformPackageName,
  isSupportedCursorSdkNodeVersion,
  isSupportedCursorSdkVersion,
  type CursorSdkLoadResult,
} from "./sdkLoaderSupport";
import type { CursorSdkLoadOptions } from "./sdkPackageDiscovery";

const TEST_PLATFORM: NodeJS.Platform = "linux";
const TEST_ARCH = "x64";
const TEST_HELPER = "@cursor/sdk-linux-x64";
const TEST_SDK_VERSION = "1.0.38";
const createdDirectories: string[] = [];

interface FakePackageOptions {
  version?: string;
  packageName?: string;
  helperVersion?: string;
  installHelper?: boolean;
  moduleSource?: string;
  exportTarget?: string;
}

interface FakePackage {
  root: string;
  nodeModulesRoot: string;
  packageRoot: string;
  entryPath: string;
  helperRoot: string;
}

const VALID_MODULE_SOURCE = `
export class Agent {
  static async create(options) { return { agentId: "new-agent", options }; }
  static async resume(agentId, options) { return { agentId, options }; }
}
export class Cursor {
  static models = { async list() { return []; } };
}
`;

afterEach(async () => {
  await Promise.all(
    createdDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

async function makeFakePackage(options: FakePackageOptions = {}): Promise<FakePackage> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "poracode-cursor-sdk-loader-")));
  createdDirectories.push(root);
  const nodeModulesRoot = join(root, "node_modules");
  const packageRoot = join(nodeModulesRoot, "@cursor", "sdk");
  const entryPath = join(packageRoot, "index.mjs");
  const helperRoot = join(nodeModulesRoot, "@cursor", "sdk-linux-x64");
  const version = options.version ?? TEST_SDK_VERSION;
  const helperVersion = options.helperVersion ?? version;

  await mkdir(packageRoot, { recursive: true });
  await writeFile(
    join(packageRoot, "package.json"),
    JSON.stringify({
      name: options.packageName ?? "@cursor/sdk",
      version,
      type: "module",
      exports: {
        ".": {
          import: options.exportTarget ?? "./index.mjs",
        },
      },
      optionalDependencies: {
        [TEST_HELPER]: version,
      },
    }),
  );
  await writeFile(entryPath, options.moduleSource ?? VALID_MODULE_SOURCE);

  if (options.installHelper !== false) {
    await mkdir(helperRoot, { recursive: true });
    await writeFile(
      join(helperRoot, "package.json"),
      JSON.stringify({ name: TEST_HELPER, version: helperVersion }),
    );
  }

  return { root, nodeModulesRoot, packageRoot, entryPath, helperRoot };
}

function baseOptions(overrides: CursorSdkLoadOptions = {}): CursorSdkLoadOptions {
  return {
    includeGlobal: false,
    nodeVersion: "22.13.0",
    platform: TEST_PLATFORM,
    arch: TEST_ARCH,
    apiKey: "test-key",
    env: {},
    ...overrides,
  };
}

function expectSuccess(result: CursorSdkLoadResult) {
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error(`Expected success, got ${result.diagnostic.code}`);
  return result.value;
}

describe("loadCursorSdk discovery", () => {
  it("loads an explicitly configured package directory without a package dependency", async () => {
    const fake = await makeFakePackage();

    const loaded = expectSuccess(
      await loadCursorSdk(baseOptions({ configuredPath: fake.packageRoot })),
    );

    expect(loaded.source).toBe("configured");
    expect(loaded.packageRoot).toBe(fake.packageRoot);
    expect(loaded.entryPath).toBe(fake.entryPath);
    expect(loaded.version).toBe(TEST_SDK_VERSION);
    expect(loaded.platformHelper).toEqual({
      name: TEST_HELPER,
      packageRoot: fake.helperRoot,
      version: TEST_SDK_VERSION,
    });
    expect(loaded.authSource).toBe("option");
    expect(loaded.module.Agent.create).toBeTypeOf("function");
    expect(loaded.module.Agent.resume).toBeTypeOf("function");
    expect(loaded.module.Cursor.models.list).toBeTypeOf("function");
  });

  it("accepts a configured entry file and a configured node_modules root", async () => {
    const fromEntry = await makeFakePackage();
    const fromModules = await makeFakePackage();

    expect(
      expectSuccess(await loadCursorSdk(baseOptions({ configuredPath: fromEntry.entryPath })))
        .packageRoot,
    ).toBe(fromEntry.packageRoot);
    expect(
      expectSuccess(
        await loadCursorSdk(baseOptions({ configuredPath: fromModules.nodeModulesRoot })),
      ).packageRoot,
    ).toBe(fromModules.packageRoot);
  });

  it("discovers the nearest project ancestor installation", async () => {
    const fake = await makeFakePackage();
    const nestedProject = join(fake.root, "workspace", "packages", "app");
    await mkdir(nestedProject, { recursive: true });

    const loaded = expectSuccess(await loadCursorSdk(baseOptions({ projectCwd: nestedProject })));

    expect(loaded.source).toBe("project");
    expect(loaded.packageRoot).toBe(fake.packageRoot);
  });

  it("resolves a recorded installation without probing any package manager", async () => {
    const fake = await makeFakePackage();
    const emptyProject = await mkdtemp(join(tmpdir(), "poracode-cursor-empty-project-"));
    createdDirectories.push(emptyProject);

    const loaded = expectSuccess(
      await loadCursorSdk(
        baseOptions({
          projectCwd: emptyProject,
          includeGlobal: true,
          env: {},
          pinnedRoot: { packageRoot: fake.packageRoot, source: "global-npm" },
        }),
        {
          // A host whose executable-derived inference finds nothing (the
          // packaged app's case) — the recorded root is the only survivor.
          executablePath: "/nonexistent/app-bundle/executable",
          resolvePackageManagerRoots: async () => {
            throw new Error("a recorded installation must not need a package-manager probe");
          },
        },
      ),
    );

    expect(loaded.source).toBe("global-npm");
    expect(loaded.packageRoot).toBe(fake.packageRoot);
  });

  it("prefers a project installation over a recorded one", async () => {
    const recorded = await makeFakePackage();
    const inProject = await makeFakePackage();

    const loaded = expectSuccess(
      await loadCursorSdk(
        baseOptions({
          projectCwd: inProject.root,
          includeGlobal: false,
          pinnedRoot: { packageRoot: recorded.packageRoot, source: "global-npm" },
        }),
      ),
    );

    expect(loaded.source).toBe("project");
    expect(loaded.packageRoot).toBe(inProject.packageRoot);
  });

  it("prefers a freshly observable install over a valid recorded one", async () => {
    const recorded = await makeFakePackage();
    const observed = await makeFakePackage();

    // The recorded root is still a working installation, but a candidate this
    // pass observes directly (here via NODE_PATH) must outrank it, so an
    // upgraded active install is picked up without anyone forgetting the pin.
    const loaded = expectSuccess(
      await loadCursorSdk(
        baseOptions({
          includeGlobal: true,
          env: { NODE_PATH: join(observed.root, "node_modules") },
          pinnedRoot: { packageRoot: recorded.packageRoot, source: "global-npm" },
        }),
        {
          resolvePackageManagerRoots: async () => {
            throw new Error("an observable installation must not need a package-manager probe");
          },
        },
      ),
    );

    expect(loaded.source).toBe("node-path");
    expect(loaded.packageRoot).toBe(observed.packageRoot);
  });

  it("prefers an active package-manager install over a stale pin when pinFallbackOnly is set", async () => {
    const stalePinned = await makeFakePackage({ version: "1.3.1", helperVersion: "1.3.1" });
    const updatedGlobal = await makeFakePackage({ version: "1.4.2", helperVersion: "1.4.2" });
    const emptyProject = await mkdtemp(join(tmpdir(), "poracode-cursor-empty-project-"));
    createdDirectories.push(emptyProject);

    const loaded = expectSuccess(
      await loadCursorSdk(
        baseOptions({
          projectCwd: emptyProject,
          includeGlobal: true,
          env: {},
          pinnedRoot: { packageRoot: stalePinned.packageRoot, source: "global-npm" },
          pinFallbackOnly: true,
        }),
        {
          executablePath: "/nonexistent/app-bundle/executable",
          resolvePackageManagerRoots: async () => [
            { root: updatedGlobal.nodeModulesRoot, source: "global-npm" },
          ],
        },
      ),
    );

    expect(loaded.source).toBe("global-npm");
    expect(loaded.packageRoot).toBe(updatedGlobal.packageRoot);
    expect(loaded.version).toBe("1.4.2");
  });

  it("falls back to the recorded pin when pinFallbackOnly sees a corrupt or incompatible active global install", async () => {
    const workingPinned = await makeFakePackage({ version: "1.3.1", helperVersion: "1.3.1" });
    const corruptGlobal = await makeFakePackage({ version: "1.4.2", helperVersion: "1.4.2" });
    await writeFile(join(corruptGlobal.packageRoot, "package.json"), "{not-valid-json", "utf8");
    const incompatibleGlobal = await makeFakePackage({ version: "0.9.0", helperVersion: "0.9.0" });
    const emptyProject = await mkdtemp(join(tmpdir(), "poracode-cursor-empty-project-"));
    createdDirectories.push(emptyProject);

    for (const brokenRoot of [corruptGlobal.nodeModulesRoot, incompatibleGlobal.nodeModulesRoot]) {
      const loaded = expectSuccess(
        await loadCursorSdk(
          baseOptions({
            projectCwd: emptyProject,
            includeGlobal: true,
            env: {},
            pinnedRoot: { packageRoot: workingPinned.packageRoot, source: "global-npm" },
            pinFallbackOnly: true,
          }),
          {
            executablePath: "/nonexistent/app-bundle/executable",
            resolvePackageManagerRoots: async () => [{ root: brokenRoot, source: "global-npm" }],
          },
        ),
      );

      expect(loaded.packageRoot).toBe(workingPinned.packageRoot);
      expect(loaded.version).toBe("1.3.1");
    }
  });

  it("checks the pinned package manager first when both npm and pnpm have installs", async () => {
    const staleNpm = await makeFakePackage({ version: "1.3.1", helperVersion: "1.3.1" });
    const updatedPnpm = await makeFakePackage({ version: "1.4.2", helperVersion: "1.4.2" });
    const emptyProject = await mkdtemp(join(tmpdir(), "poracode-cursor-empty-project-"));
    createdDirectories.push(emptyProject);

    const loaded = expectSuccess(
      await loadCursorSdk(
        baseOptions({
          projectCwd: emptyProject,
          includeGlobal: true,
          env: {},
          pinnedRoot: { packageRoot: staleNpm.packageRoot, source: "global-pnpm" },
          pinFallbackOnly: true,
        }),
        {
          executablePath: "/nonexistent/app-bundle/executable",
          resolvePackageManagerRoots: async () => [
            { root: staleNpm.nodeModulesRoot, source: "global-npm" },
            { root: updatedPnpm.nodeModulesRoot, source: "global-pnpm" },
          ],
        },
      ),
    );

    expect(loaded.source).toBe("global-pnpm");
    expect(loaded.packageRoot).toBe(updatedPnpm.packageRoot);
    expect(loaded.version).toBe("1.4.2");
  });

  it("falls back to the pinned installation when pinFallbackOnly probes find nothing", async () => {
    const pinned = await makeFakePackage({ version: "1.3.1", helperVersion: "1.3.1" });
    const emptyProject = await mkdtemp(join(tmpdir(), "poracode-cursor-empty-project-"));
    createdDirectories.push(emptyProject);

    const loaded = expectSuccess(
      await loadCursorSdk(
        baseOptions({
          projectCwd: emptyProject,
          includeGlobal: true,
          env: {},
          pinnedRoot: { packageRoot: pinned.packageRoot, source: "global-npm" },
          pinFallbackOnly: true,
        }),
        {
          executablePath: "/nonexistent/app-bundle/executable",
          resolvePackageManagerRoots: async () => [],
        },
      ),
    );

    expect(loaded.source).toBe("global-npm");
    expect(loaded.packageRoot).toBe(pinned.packageRoot);
    expect(loaded.version).toBe("1.3.1");
  });

  it("keeps looking when a recorded root is gone instead of failing the load", async () => {
    const observed = await makeFakePackage();
    const emptyProject = await mkdtemp(join(tmpdir(), "poracode-cursor-empty-project-"));
    createdDirectories.push(emptyProject);
    const gone = join(
      await realpath(await mkdtemp(join(tmpdir(), "poracode-cursor-gone-"))),
      "node_modules",
      "@cursor",
      "sdk",
    );

    const loaded = expectSuccess(
      await loadCursorSdk(
        baseOptions({
          projectCwd: emptyProject,
          includeGlobal: true,
          env: { NODE_PATH: join(observed.root, "node_modules") },
          pinnedRoot: { packageRoot: gone, source: "global-npm" },
        }),
        { executablePath: "/nonexistent/app-bundle/executable" },
      ),
    );

    expect(loaded.packageRoot).toBe(observed.packageRoot);
  });

  it("treats a recorded root holding something else as a miss, not a broken package", async () => {
    const observed = await makeFakePackage();
    const emptyProject = await mkdtemp(join(tmpdir(), "poracode-cursor-empty-project-"));
    createdDirectories.push(emptyProject);
    const squatter = await makeFakePackage({ packageName: "@other/thing" });

    const loaded = expectSuccess(
      await loadCursorSdk(
        baseOptions({
          projectCwd: emptyProject,
          includeGlobal: true,
          env: { NODE_PATH: join(observed.root, "node_modules") },
          pinnedRoot: { packageRoot: squatter.packageRoot, source: "global-npm" },
        }),
        { executablePath: "/nonexistent/app-bundle/executable" },
      ),
    );

    // An untracked candidate with a bad manifest is a hard `package_invalid`;
    // a recorded one must degrade to ordinary discovery instead.
    expect(loaded.packageRoot).toBe(observed.packageRoot);
  });

  it("discovers NODE_PATH and explicit global installations", async () => {
    const fromNodePath = await makeFakePackage();
    const fromExplicitRoot = await makeFakePackage();
    const emptyProject = await mkdtemp(join(tmpdir(), "poracode-cursor-empty-project-"));
    createdDirectories.push(emptyProject);

    const nodePathLoaded = expectSuccess(
      await loadCursorSdk(
        baseOptions({
          projectCwd: emptyProject,
          includeGlobal: true,
          env: { NODE_PATH: `${fromNodePath.nodeModulesRoot}${delimiter}` },
        }),
        { resolvePackageManagerRoots: async () => [] },
      ),
    );
    expect(nodePathLoaded.source).toBe("node-path");

    const explicitLoaded = expectSuccess(
      await loadCursorSdk(
        baseOptions({
          projectCwd: emptyProject,
          includeGlobal: true,
          env: {},
          globalPackageRoots: [fromExplicitRoot.nodeModulesRoot],
        }),
        { resolvePackageManagerRoots: async () => [] },
      ),
    );
    expect(explicitLoaded.source).toBe("global-explicit");
  });

  it("uses npm/pnpm global roots returned by the safe host probe", async () => {
    const fake = await makeFakePackage();
    const emptyProject = await mkdtemp(join(tmpdir(), "poracode-cursor-empty-project-"));
    createdDirectories.push(emptyProject);

    const loaded = expectSuccess(
      await loadCursorSdk(
        baseOptions({
          projectCwd: emptyProject,
          includeGlobal: true,
          env: {},
        }),
        {
          executablePath: join(emptyProject, "bin", "node"),
          resolvePackageManagerRoots: async () => [
            { root: join(emptyProject, "missing"), source: "global-npm" },
            { root: fake.nodeModulesRoot, source: "global-pnpm" },
          ],
        },
      ),
    );

    expect(loaded.source).toBe("global-pnpm");
  });

  it("does not fall back when an explicit path points at another package", async () => {
    const invalid = await makeFakePackage({ packageName: "cursor-agent" });
    const valid = await makeFakePackage();

    const result = await loadCursorSdk(
      baseOptions({
        configuredPath: invalid.packageRoot,
        includeGlobal: true,
        globalPackageRoots: [valid.nodeModulesRoot],
      }),
      { resolvePackageManagerRoots: async () => [] },
    );

    expect(result).toMatchObject({
      ok: false,
      diagnostic: { code: "configured_path_invalid" },
    });
  });

  it("reports all checked locations when the package is missing", async () => {
    const emptyProject = await mkdtemp(join(tmpdir(), "poracode-cursor-empty-project-"));
    createdDirectories.push(emptyProject);

    const result = await loadCursorSdk(baseOptions({ projectCwd: emptyProject }));

    expect(result).toMatchObject({
      ok: false,
      diagnostic: {
        code: "package_missing",
        details: { checkedPaths: expect.arrayContaining([]) },
      },
    });
    const checkedPaths = result.ok ? [] : result.diagnostic.details?.checkedPaths;
    expect(checkedPaths).toContain(join(emptyProject, "node_modules", "@cursor", "sdk"));
  });
});

describe("loadCursorSdk compatibility checks", () => {
  it("rejects Node versions older than 22.13 before package discovery", async () => {
    const result = await loadCursorSdk(baseOptions({ nodeVersion: "v22.12.9" }));
    expect(result).toMatchObject({
      ok: false,
      diagnostic: { code: "node_incompatible" },
    });
  });

  it("reports WSL as a cross-environment worker requirement", async () => {
    const result = await loadCursorSdk(
      baseOptions({ environment: { kind: "wsl", distro: "Ubuntu-24.04" } }),
    );
    expect(result).toMatchObject({
      ok: false,
      diagnostic: {
        code: "cross_environment_unsupported",
        details: { distro: "Ubuntu-24.04" },
      },
    });
  });

  it("rejects platforms for which Cursor publishes no helper", async () => {
    const result = await loadCursorSdk(baseOptions({ platform: "freebsd", arch: "riscv64" }));
    expect(result).toMatchObject({
      ok: false,
      diagnostic: { code: "platform_unsupported" },
    });
  });

  it("rejects incompatible SDK major versions", async () => {
    const fake = await makeFakePackage({ version: "2.0.0" });
    const result = await loadCursorSdk(baseOptions({ configuredPath: fake.packageRoot }));
    expect(result).toMatchObject({
      ok: false,
      diagnostic: { code: "version_incompatible" },
    });
  });

  it.each(["1.0.23", "1.0.31", "1.0.37"])("rejects pre-upgrade SDK %s", async (version) => {
    const fake = await makeFakePackage({ version, helperVersion: version });
    const result = await loadCursorSdk(baseOptions({ configuredPath: fake.packageRoot }));

    expect(result).toEqual({
      ok: false,
      diagnostic: {
        code: "version_incompatible",
        message: `Grok Build SDK ${version} (@cursor/sdk) is not compatible with this integration. Install version 1.0.38 or later in the stable 1.x series.`,
        recoverable: true,
        details: {
          detectedVersion: version,
          supportedRange: ">=1.0.38 <2.0.0",
        },
      },
    });
  });

  it("distinguishes missing and mismatched platform helpers", async () => {
    const missing = await makeFakePackage({ installHelper: false });
    const mismatched = await makeFakePackage({ helperVersion: "1.0.23" });

    const missingResult = await loadCursorSdk(baseOptions({ configuredPath: missing.packageRoot }));
    expect(missingResult).toMatchObject({
      ok: false,
      diagnostic: { code: "platform_helper_missing" },
    });

    const mismatchResult = await loadCursorSdk(
      baseOptions({ configuredPath: mismatched.packageRoot }),
    );
    expect(mismatchResult).toMatchObject({
      ok: false,
      diagnostic: { code: "platform_helper_incompatible" },
    });
  });

  it("rejects entry points outside the package directory", async () => {
    const fake = await makeFakePackage({ exportTarget: "../../../outside.mjs" });
    await writeFile(join(fake.root, "outside.mjs"), VALID_MODULE_SOURCE);

    const result = await loadCursorSdk(baseOptions({ configuredPath: fake.packageRoot }));

    expect(result).toMatchObject({
      ok: false,
      diagnostic: { code: "package_invalid" },
    });
  });

  it("validates only the stable public API essentials", async () => {
    const fake = await makeFakePackage({
      moduleSource: `
        export class Agent { static async create() {} }
        export class Cursor { static models = { async list() { return []; } }; }
      `,
    });

    const result = await loadCursorSdk(baseOptions({ configuredPath: fake.packageRoot }));

    expect(result).toMatchObject({
      ok: false,
      diagnostic: {
        code: "module_api_incompatible",
        details: { missingExports: ["Agent.resume"] },
      },
    });
  });

  it("accepts the public API under a CommonJS-style default export", async () => {
    const fake = await makeFakePackage();
    const Agent = {
      create: async () => ({}),
      resume: async () => ({}),
    };
    const Cursor = { models: { list: async () => [] } };

    const loaded = expectSuccess(
      await loadCursorSdk(baseOptions({ configuredPath: fake.packageRoot }), {
        importModule: async () => ({ default: { Agent, Cursor } }),
      }),
    );

    expect(loaded.module.Agent).toBe(Agent);
    expect(loaded.module.Cursor).toBe(Cursor);
  });

  it("distinguishes import failures from missing packages", async () => {
    const fake = await makeFakePackage();

    const result = await loadCursorSdk(baseOptions({ configuredPath: fake.packageRoot }), {
      importModule: async () => {
        throw Object.assign(new Error("broken transitive dependency"), {
          code: "ERR_MODULE_NOT_FOUND",
        });
      },
    });

    expect(result).toMatchObject({
      ok: false,
      diagnostic: { code: "module_load_failed" },
    });
  });
});

describe("loadCursorSdk authentication", () => {
  it("reports missing API-key auth after validating the installed SDK", async () => {
    const fake = await makeFakePackage();

    const result = await loadCursorSdk(
      baseOptions({
        configuredPath: fake.packageRoot,
        apiKey: " ",
        env: {},
      }),
    );

    expect(result).toMatchObject({
      ok: false,
      diagnostic: { code: "auth_missing" },
    });
  });

  it.each(["CURSOR_API_KEY", "GROK_BUILD_API_KEY"])(
    "recognizes %s without returning its value",
    async (variable) => {
      const fake = await makeFakePackage();
      const options = baseOptions({
        configuredPath: fake.packageRoot,
        env: { [variable]: "environment-secret" },
      });
      delete options.apiKey;

      const loaded = expectSuccess(await loadCursorSdk(options));

      expect(loaded.authSource).toBe("environment");
      expect(JSON.stringify(loaded)).not.toContain("environment-secret");
    },
  );
});

describe("Cursor SDK version and runtime diagnostics", () => {
  it('isSupportedCursorSdkNodeVersion maps "22.12.99"', () => {
    expect(isSupportedCursorSdkNodeVersion("22.12.99")).toBe(false);
  });

  it('isSupportedCursorSdkNodeVersion maps "v22.13.0"', () => {
    expect(isSupportedCursorSdkNodeVersion("v22.13.0")).toBe(true);
  });

  it('isSupportedCursorSdkNodeVersion maps "22.13"', () => {
    expect(isSupportedCursorSdkNodeVersion("22.13")).toBe(true);
  });

  it('isSupportedCursorSdkNodeVersion maps "23.0.0"', () => {
    expect(isSupportedCursorSdkNodeVersion("23.0.0")).toBe(true);
  });

  it('isSupportedCursorSdkNodeVersion maps "not-a-version"', () => {
    expect(isSupportedCursorSdkNodeVersion("not-a-version")).toBe(false);
  });

  it('isSupportedCursorSdkVersion maps "1.0.23"', () => {
    expect(isSupportedCursorSdkVersion("1.0.23")).toBe(false);
  });

  it('isSupportedCursorSdkVersion maps "1.0.31"', () => {
    expect(isSupportedCursorSdkVersion("1.0.31")).toBe(false);
  });

  it('isSupportedCursorSdkVersion maps "1.0.37"', () => {
    expect(isSupportedCursorSdkVersion("1.0.37")).toBe(false);
  });

  it('isSupportedCursorSdkVersion maps "1.0.38"', () => {
    expect(isSupportedCursorSdkVersion("1.0.38")).toBe(true);
  });

  it('isSupportedCursorSdkVersion maps "1.1.0"', () => {
    expect(isSupportedCursorSdkVersion("1.1.0")).toBe(true);
  });

  it('isSupportedCursorSdkVersion maps "1.99.4"', () => {
    expect(isSupportedCursorSdkVersion("1.99.4")).toBe(true);
  });

  it('isSupportedCursorSdkVersion maps "1.0.38-beta.1"', () => {
    expect(isSupportedCursorSdkVersion("1.0.38-beta.1")).toBe(false);
  });

  it('isSupportedCursorSdkVersion maps "0.99.0"', () => {
    expect(isSupportedCursorSdkVersion("0.99.0")).toBe(false);
  });

  it('isSupportedCursorSdkVersion maps "2.0.0"', () => {
    expect(isSupportedCursorSdkVersion("2.0.0")).toBe(false);
  });

  it("maps only platform packages published by Cursor", () => {
    expect(cursorSdkPlatformPackageName("darwin", "arm64")).toBe("@cursor/sdk-darwin-arm64");
    expect(cursorSdkPlatformPackageName("darwin", "x64")).toBe("@cursor/sdk-darwin-x64");
    expect(cursorSdkPlatformPackageName("linux", "arm64")).toBe("@cursor/sdk-linux-arm64");
    expect(cursorSdkPlatformPackageName("linux", "x64")).toBe("@cursor/sdk-linux-x64");
    expect(cursorSdkPlatformPackageName("win32", "x64")).toBe("@cursor/sdk-win32-x64");
    expect(cursorSdkPlatformPackageName("win32", "arm64")).toBeUndefined();
  });

  it("classifies invalid auth and late platform-helper import failures", () => {
    const auth = Object.assign(new Error("nope"), {
      name: "AuthenticationError",
      status: 401,
    });
    expect(classifyCursorSdkRuntimeError(auth)).toMatchObject({ code: "auth_invalid" });
    for (const code of ["unauthenticated", "BAD_API_KEY", "BAD_USER_API_KEY"]) {
      expect(
        classifyCursorSdkRuntimeError(Object.assign(new Error("nope"), { code })),
      ).toMatchObject({ code: "auth_invalid" });
    }

    const helper = Object.assign(new Error("Cannot find package '@cursor/sdk-linux-x64'"), {
      code: "ERR_MODULE_NOT_FOUND",
    });
    expect(classifyCursorSdkRuntimeError(helper)).toMatchObject({
      code: "platform_helper_missing",
      details: { platformHelper: "@cursor/sdk-linux-x64" },
    });
    expect(classifyCursorSdkRuntimeError(new Error("network failed"))).toBeUndefined();
  });
});
