import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProjectLocation, ThreadConfig } from "@/shared/contracts";
import { toWslUncPath } from "@/shared/wsl";
import {
  adapterForLaunch,
  createKnownSessionRef,
  detectAgentInstall,
  prepareAgentLocationEnvironment,
  primeWslLaunchEnvironment,
  watchSessionPaths,
} from "../base";
import { createAcpStructuredSession, createSharedAcpStructuredSession } from "../acp";
import { ensureWslDirectory, resolveInstallNodePath } from "../plugin/installerBase";
import { createGrokSdkSession } from "../cursor";
import { probeGrokSdkRuntime } from "../cursor/sdkDetection";
import { capabilitiesForPresentation } from "@/shared/agentSelection";
import { grokDefaultCapabilities } from "./detection";
import { createGrokAdapter, createGrokProfileAdapter } from "./index";
import { grokProfileHomePath, resolveGrokProfileSessionDir } from "./profile";

const mocks = vi.hoisted(() => ({ home: "", distroHome: new Map<string, string>() }));

vi.mock("node:os", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:os")>()),
  homedir: () => mocks.home,
}));

vi.mock("../base", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../base")>()),
  getCachedWslHomeDirectory: (name: string) => mocks.distroHome.get(name),
  prepareAgentLocationEnvironment: vi.fn<typeof prepareAgentLocationEnvironment>(),
  resolveTildePath: async (path: string, location: ProjectLocation) =>
    location.kind === "wsl"
      ? `${mocks.distroHome.get(location.distro)}/${path.slice(2)}`
      : join(mocks.home, path.slice(2)),
  detectAgentInstall: vi.fn<typeof detectAgentInstall>(async (_ctx, spec) => ({
    kind: spec.kind,
    label: spec.label,
    installed: true,
    authState: "missing",
    capabilities: spec.capabilities,
    ...(typeof spec.loginCommand === "string" ? { loginCommand: spec.loginCommand } : {}),
  })),
  watchSessionPaths: vi.fn<typeof watchSessionPaths>(),
}));

vi.mock("../plugin/installerBase", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../plugin/installerBase")>()),
  ensureWslDirectory: vi.fn<typeof ensureWslDirectory>(),
  resolveInstallNodePath: vi.fn<typeof resolveInstallNodePath>(async () => ({
    ok: true,
    nodePath: process.execPath,
  })),
}));

vi.mock("../acp", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../acp")>()),
  createAcpStructuredSession: vi.fn<typeof createAcpStructuredSession>(),
  createSharedAcpStructuredSession: vi.fn<typeof createSharedAcpStructuredSession>(),
}));

vi.mock("../cursor", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../cursor")>()),
  createGrokSdkSession: vi.fn<typeof createGrokSdkSession>(),
}));

vi.mock("../cursor/sdkDetection", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../cursor/sdkDetection")>()),
  probeGrokSdkRuntime: vi.fn<typeof probeGrokSdkRuntime>(async (_ctx, credentials) =>
    credentials?.kind === "profile" && !credentials.apiKey
      ? { installed: true, authState: "missing", version: "1.5.3", models: [] }
      : {
          installed: true,
          authState: "authenticated",
          source: "npm",
          version: "1.5.3",
          models: [],
          authenticatedAs: "sdk@example.test",
        },
  ),
}));

const config: ThreadConfig = { model: "grok-4.6" };
const workId = "work";
const otherId = "personal";
const sessionId = "abad1dea-cafe-4ace-8637-abcdefabcdef";

function profile(id: string) {
  return createGrokProfileAdapter({
    id,
    driver: "grok",
    displayName: id === workId ? "Work" : "Personal",
    environment: { CURSOR_API_KEY: { value: "sdk-only-sentinel" } },
  });
}

function distro(name: string): ProjectLocation {
  return {
    kind: "wsl",
    distro: name,
    linuxPath: "/checkout",
    uncPath: toWslUncPath(name, "/checkout"),
  };
}

describe("Grok Build account profile", () => {
  let native: ProjectLocation;

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.home = mkdtempSync(join(tmpdir(), "poracode-grok-profile-test-"));
    mocks.distroHome.set("Ubuntu", "/home/ubuntu");
    mocks.distroHome.set("Debian", "/home/debian");
    native = { kind: process.platform === "win32" ? "windows" : "posix", path: mocks.home };
    vi.stubEnv("PORACODE_DATA_DIR", join(mocks.home, "host-data"));
    vi.stubEnv("GROK_HOME", join(mocks.home, "outside-profile"));
    vi.stubEnv("XAI_API_KEY", "ambient-sentinel");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    mocks.distroHome.clear();
    rmSync(mocks.home, { recursive: true, force: true });
  });

  it("uses one account for native terminal, one-shot, ACP, detection and auth without inheriting keys", async () => {
    const work = profile(workId);
    expect([work.kind, work.label]).toEqual(["grok:work", "Grok Build Work"]);
    const launched = await work.buildLaunchArgv(native, config, "", undefined, {});
    const personal = await profile(otherId).buildLaunchArgv(native, config, "", undefined, {});
    const base = await createGrokAdapter().buildLaunchArgv(native, config, "", undefined, {});
    const home = join(mocks.home, grokProfileHomePath(workId).slice(2));
    expect(launched.env).toMatchObject({
      GROK_HOME: home,
      GROK_AUTH_PATH: join(home, "auth.json"),
      GROK_AUTH: "",
      GROK_AUTH_PROVIDER_COMMAND: "",
      XAI_API_KEY: "",
      CURSOR_API_KEY: "",
    });
    expect(personal.env?.["GROK_HOME"]).not.toBe(home);
    expect(personal.args[1]).not.toBe(launched.args[1]);
    expect(base.env).toEqual({ CURSOR_API_KEY: "", GROK_BUILD_API_KEY: "", CURSOR_AUTH_TOKEN: "" });
    expect(base.args).not.toContain("--leader-socket");
    expect(
      await work.buildOneShotCommand?.("grok-4.6", undefined, "fixture", native),
    ).toMatchObject({
      command: "grok",
      args: expect.arrayContaining(launched.args.slice(0, 2)),
      env: launched.env,
    });
    const status = await work.detectInstall();
    expect(detectAgentInstall).toHaveBeenLastCalledWith(
      undefined,
      expect.objectContaining({
        kind: "grok:work",
        baseSpawnEnv: launched.env,
      }),
    );
    expect(status.loginCommand).toContain(launched.args[1]);
    expect(status.authMethods).toEqual([
      expect.objectContaining({ type: "terminal", env: launched.env }),
    ]);
    const logout = await work.buildAcpLogoutCommand?.();
    expect(logout?.env).toMatchObject(launched.env!);
    const logoutArgs = logout?.args ?? [];
    const renderedLogout = logoutArgs.includes("-EncodedCommand")
      ? Buffer.from(logoutArgs.at(-1) ?? "", "base64").toString("utf16le")
      : `${logout?.command ?? ""} ${logoutArgs.join(" ")}`;
    expect(renderedLogout).toContain("logout");
    const shared = {
      threadId: "work-thread",
      projectLocation: native,
      config,
      presentationMode: "gui" as const,
    };
    await work.createStructuredSession?.(shared);
    await profile(otherId).createStructuredSession?.({ ...shared, threadId: "personal-thread" });
    expect(createSharedAcpStructuredSession).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ env: expect.objectContaining(launched.env!) }),
      expect.objectContaining({ acpFsAgentHomeDirs: [grokProfileHomePath(workId).slice(2)] }),
      { scope: "grok:work" },
      expect.anything(),
    );
    expect(createSharedAcpStructuredSession).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ env: expect.objectContaining(personal.env!) }),
      expect.anything(),
      { scope: "grok:personal" },
      expect.anything(),
    );
    expect(work.nativeMcpConfig?.({ envKind: "posix" })?.path).toBe(join(home, "config.toml"));
    expect(work.skillSupport?.roots[0]?.globalBasePath).toBe(grokProfileHomePath(workId));
    expect(
      grokProfileHomePath(workId, { PORACODE_DATA_DIR: join(mocks.home, "different-owner") }),
    ).not.toBe(grokProfileHomePath(workId));
  });

  it("publishes CLI, ACP, and independent SDK on one base or profile status", async () => {
    for (const adapter of [createGrokAdapter(), profile(workId)]) {
      const status = await adapter.detectInstall();
      expect(status.kind).toBe(adapter.kind);
      expect(status.capabilities.presentationModes).toEqual(
        expect.arrayContaining(["gui", "terminal"]),
      );
      expect(capabilitiesForPresentation(status.capabilities, "terminal").runtimeLabel).toBe("CLI");
      expect(capabilitiesForPresentation(status.capabilities, "gui").runtimeLabel).toBe("ACP");
      expect(status.runtimeVariants).toMatchObject({
        acp: { authState: "missing", authUsesProviderLogin: true },
        sdk: {
          authState: "authenticated",
          authUsesProviderLogin: false,
          version: "1.5.3",
          capabilities: { runtimeLabel: "SDK" },
          providerMetadata: { authenticatedAs: "sdk@example.test" },
        },
      });
      expect(status.sessionRuntimeRouting).toEqual({
        prefixes: { "sdk:": "sdk" },
        fallbackRuntime: "acp",
      });
    }
    expect(probeGrokSdkRuntime).toHaveBeenNthCalledWith(1, undefined, { kind: "base" });
    expect(probeGrokSdkRuntime).toHaveBeenNthCalledWith(2, undefined, {
      kind: "profile",
      apiKey: "sdk-only-sentinel",
    });
  });

  it("preserves exact reconnect routing, defaults new sessions to ACP, and supports SDK-only hosts", async () => {
    const work = profile(workId);
    await work.detectInstall();
    const input = {
      threadId: "work-thread",
      projectLocation: native,
      config,
      presentationMode: "gui" as const,
    };
    await work.createStructuredSession?.(input);
    expect(createSharedAcpStructuredSession).toHaveBeenCalledTimes(1);
    const explicitSdk = { ...input, config: { ...config, runtimeVariant: "sdk" } };
    await work.createStructuredSession?.(explicitSdk);
    expect(createGrokSdkSession).toHaveBeenLastCalledWith(explicitSdk, {
      kind: "profile",
      apiKey: "sdk-only-sentinel",
    });
    const resumeAcp = createKnownSessionRef(sessionId);
    await work.createStructuredSession?.({ ...explicitSdk, sessionRef: resumeAcp });
    expect(createSharedAcpStructuredSession).toHaveBeenCalledTimes(2);
    expect(createSharedAcpStructuredSession).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ sessionRef: resumeAcp }),
      expect.anything(),
      expect.anything(),
    );
    const sdkRef = createKnownSessionRef(`sdk:${sessionId}`);
    const resumeSdk = {
      ...input,
      config: { ...config, runtimeVariant: "acp" },
      sessionRef: sdkRef,
    };
    await work.createStructuredSession?.(resumeSdk);
    expect(createGrokSdkSession).toHaveBeenLastCalledWith(resumeSdk, expect.anything());
    await expect(work.buildResumeArgv(native, config, "", sdkRef)).rejects.toThrow(
      "Grok Build SDK only supports Chat",
    );
    await expect(
      work.buildLaunchArgv(native, explicitSdk.config, "", undefined, {}),
    ).rejects.toThrow("Grok Build SDK only supports Chat");

    const cliOnly = createGrokProfileAdapter({ id: "no-sdk-key", driver: "grok" });
    const cliStatus = await cliOnly.detectInstall();
    expect(cliStatus.runtimeVariants?.sdk).toMatchObject({
      installed: true,
      authState: "missing",
    });
    expect(probeGrokSdkRuntime).toHaveBeenLastCalledWith(undefined, { kind: "profile" });

    vi.mocked(detectAgentInstall).mockResolvedValueOnce({
      kind: "grok",
      label: "Grok Build",
      capabilities: grokDefaultCapabilities,
      authState: "unknown",
      installed: false,
    });
    const sdkOnly = createGrokAdapter();
    const sdkStatus = await sdkOnly.detectInstall();
    expect(sdkStatus.installed).toBe(true);
    expect(sdkStatus.capabilities.presentationModes).toEqual(["gui"]);
    expect(sdkStatus.runtimeVariants?.acp?.installed).toBe(false);
    expect(capabilitiesForPresentation(sdkStatus.capabilities, "gui").runtimeLabel).toBe("SDK");
    await sdkOnly.createStructuredSession?.(input);
    expect(createGrokSdkSession).toHaveBeenLastCalledWith(input, { kind: "base" });
  });

  it.each([false, true])(
    "pins each location and runtime across parallel detections (WSL first: %s)",
    async (wslFirst) => {
      const work = profile(workId);
      const ubuntu = distro("Ubuntu");
      const statuses = (["native", "wsl"] as const).map((env) => ({
        kind: work.kind,
        label: work.label,
        installed: env === "native",
        authState: env === "native" ? ("missing" as const) : ("unknown" as const),
        capabilities: {
          ...grokDefaultCapabilities,
          fastModels: [`${env}-model`],
          presentationCapabilities: {
            terminal: { models: [{ id: `${env}-model`, label: env }], runtimeLabel: "CLI" },
            gui: { models: [{ id: `${env}-model`, label: env }], runtimeLabel: "ACP" },
          },
        },
      }));
      const detect = vi.mocked(detectAgentInstall);
      const original = detect.getMockImplementation()!;
      const sdk = vi.mocked(probeGrokSdkRuntime);
      const originalSdk = sdk.getMockImplementation()!;
      let letSecondComplete!: () => void;
      const secondCanComplete = new Promise<void>((resolve) => {
        letSecondComplete = resolve;
      });
      detect.mockImplementation(async (ctx) => {
        const isWsl = ctx?.envKind === "wsl";
        if (isWsl !== wslFirst) await secondCanComplete;
        return statuses[isWsl ? 1 : 0]!;
      });
      sdk.mockImplementation(async (ctx, credentials) => {
        expect(credentials).toEqual({ kind: "profile", apiKey: "sdk-only-sentinel" });
        return ctx?.envKind === "wsl"
          ? {
              installed: true,
              authState: "authenticated",
              models: [{ id: "sdk-wsl", displayName: "SDK WSL" }],
            }
          : { installed: true, authState: "missing", models: [] };
      });
      const hostNative = () => work.detectInstall();
      const hostWsl = () => work.detectInstall({ envKind: "wsl", wslDistro: "Ubuntu" });
      const check = () => {
        const cli = adapterForLaunch(work, { location: native, presentationMode: "terminal" });
        const sdkView = adapterForLaunch(work, { location: ubuntu, presentationMode: "gui" });
        expect(cli.capabilities).toMatchObject({
          liveInputMode: "terminal",
          models: [{ id: "native-model" }],
        });
        expect(sdkView.capabilities).toMatchObject({
          liveInputMode: "server",
          runtimeLabel: "SDK",
          models: [{ id: "sdk-wsl" }],
        });
        expect(
          adapterForLaunch(work, {
            location: native,
            presentationMode: "gui",
            config: { ...config, runtimeVariant: "sdk" },
            sessionRef: createKnownSessionRef(sessionId),
          }).capabilities,
        ).toMatchObject({ liveInputMode: "server", runtimeLabel: "ACP" });
        return cli;
      };
      try {
        const [first, second] = wslFirst ? [hostWsl, hostNative] : [hostNative, hostWsl];
        const runs = [first(), second()] as const;
        await runs[0];
        letSecondComplete();
        await runs[1];
        const cli = check();
        await first();
        check();
        expect(cli.capabilities.models[0]?.id).toBe("native-model");
        await expect(
          work.buildOneShotCommand?.("native-model", undefined, "fixture", native, true),
        ).resolves.toMatchObject({ args: expect.arrayContaining(["native-model-build-fast"]) });
        expect(
          await work.buildOneShotCommand?.("wsl-model", undefined, "fixture", ubuntu),
        ).toBeUndefined();
      } finally {
        letSecondComplete();
        detect.mockImplementation(original);
        sdk.mockImplementation(originalSdk);
      }
    },
  );

  it("stages, verifies and uninstalls one profile's hooks independently", async () => {
    const work = profile(workId);
    const personal = profile(otherId);
    const ctx = {
      envKind: process.platform === "win32" ? ("windows" as const) : ("posix" as const),
      baseDir: join(mocks.home, "host-data"),
    };
    expect(await work.installPlugin?.(ctx)).toMatchObject({ ok: true });
    expect(await personal.installPlugin?.(ctx)).toMatchObject({ ok: true });
    expect(await work.isPluginInstalled?.(ctx)).toMatchObject({ installed: true });
    expect(await personal.isPluginInstalled?.(ctx)).toMatchObject({ installed: true });
    await work.uninstallPlugin?.(ctx);
    expect(await work.isPluginInstalled?.(ctx)).toMatchObject({ installed: false });
    expect(await personal.isPluginInstalled?.(ctx)).toMatchObject({ installed: true });
    expect(await createGrokAdapter().isPluginInstalled?.(ctx)).toMatchObject({ installed: false });
  });

  it("rediscovers and reconnects only inside the same account after rebuilding adapters", async () => {
    const work = profile(workId);
    const launch = await work.buildLaunchArgv(native, config, "", undefined, {});
    const dir = resolveGrokProfileSessionDir(workId, native, sessionId);
    expect(dir).toContain(launch.env?.["GROK_HOME"]);
    mkdirSync(dir!, { recursive: true });
    const reconnect = profile(workId);
    expect((await reconnect.discoverSessionRef?.(native))?.providerSessionId).toBe(sessionId);
    expect(await profile(otherId).discoverSessionRef?.(native)).toBeUndefined();
    expect(await createGrokAdapter().discoverSessionRef?.(native)).toBeUndefined();
    await expect(
      reconnect.buildResumeArgv(native, config, "", createKnownSessionRef(sessionId)),
    ).resolves.toMatchObject({ args: expect.arrayContaining(["-r", sessionId]), env: launch.env });
    await expect(
      profile(otherId).buildResumeArgv(native, config, "", createKnownSessionRef(sessionId)),
    ).resolves.toMatchObject({ args: expect.arrayContaining(["-s", sessionId]) });
    reconnect.watchSessionRef?.(native, () => {});
    expect(watchSessionPaths).toHaveBeenCalledWith(
      native,
      [join(dir!, "..")],
      expect.any(Function),
      expect.any(String),
    );
  });

  it("selects the WSL distro's home and scopes ACP, login, MCP and media to that target", async () => {
    const work = profile(workId);
    const ubuntu = distro("Ubuntu");
    const debian = distro("Debian");
    primeWslLaunchEnvironment("Ubuntu", { shellPath: "/bin/bash", home: "/home/ubuntu" });
    const launch = await work.buildLaunchArgv(ubuntu, config, "", undefined, {});
    const ubuntuHome = `/home/ubuntu/${grokProfileHomePath(workId).slice(2)}`;
    const debianHome = `/home/debian/${grokProfileHomePath(workId).slice(2)}`;
    expect(launch.env?.["GROK_HOME"]).toBe(ubuntuHome);
    expect((await work.buildLaunchArgv(debian, config, "", undefined, {})).env?.["GROK_HOME"]).toBe(
      debianHome,
    );
    expect(ensureWslDirectory).toHaveBeenCalledWith("Ubuntu", ubuntuHome, { mode: 0o700 });
    expect(ensureWslDirectory).toHaveBeenCalledWith("Debian", debianHome, { mode: 0o700 });
    const status = await work.detectInstall({ envKind: "wsl", wslDistro: "Ubuntu" });
    expect(status.loginCommand).toContain("--device-auth");
    expect(status.authMethods?.[0]).toMatchObject({ env: launch.env });
    await work.createStructuredSession?.({
      threadId: "wsl-thread",
      projectLocation: ubuntu,
      config,
      presentationMode: "gui",
      sessionRef: createKnownSessionRef(sessionId),
    });
    const [command, input] = vi.mocked(createAcpStructuredSession).mock.calls[0]!;
    expect(command.args.slice(0, 5)).toEqual(["-d", "Ubuntu", "--cd", "/checkout", "--exec"]);
    expect(command.args.join(" ")).toContain(ubuntuHome);
    expect(input.sessionRef?.providerSessionId).toBe(sessionId);
    expect(work.nativeMcpConfig?.({ envKind: "wsl", wslDistro: "Ubuntu" })?.path).toBe(
      toWslUncPath("Ubuntu", `${ubuntuHome}/config.toml`),
    );
    expect(resolveGrokProfileSessionDir(workId, debian, sessionId)).toBe(
      toWslUncPath("Debian", `${debianHome}/sessions/%2Fcheckout/${sessionId}`),
    );
    expect(resolveGrokProfileSessionDir(workId, distro("Unavailable"), sessionId)).toBeNull();
    expect(resolveGrokProfileSessionDir(workId, debian, "..")).toBeNull();
  });
});
