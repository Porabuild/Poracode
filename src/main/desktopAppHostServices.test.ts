import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ComputerUseDesktopOverlayOptions } from "./computer-use/ComputerUseDesktopOverlay";
import type { DesktopHostServicesDeps } from "./desktopAppHostServices";
import { resolvePoracodePaths } from "@/shared/poracodePaths";

const hoisted = vi.hoisted(() => ({
  overlayOptions: null as ComputerUseDesktopOverlayOptions | null,
}));

vi.mock("electron", () => ({
  app: { isPackaged: false, getPath: () => "/tmp/poracode-host-services-test" },
  session: { fromPartition: () => ({}) },
}));

vi.mock("./browser", () => ({
  BrowserPanelManager: class {
    addEventListener() {
      return () => {};
    }
  },
  BrowserMcpIngress: class {},
}));

vi.mock("@/main/hostServices/RemoteBrowserGateway", () => ({
  RemoteBrowserGateway: class {},
}));

vi.mock("./computer-use", () => ({
  ComputerUseDesktopOverlay: class {
    constructor(options: ComputerUseDesktopOverlayOptions) {
      hoisted.overlayOptions = options;
    }
  },
  LockedComputerUseAdmin: class {},
  resolveLockedComputerUseResourcesDir: (helperRoot: string) =>
    `${helperRoot}/../locked-computer-use`,
}));

vi.mock("@/shared/computerUseHelperBinary", () => ({
  isComputerUseBackendAvailable: () => true,
}));

vi.mock("@/main/hostServices/composeHostServices", () => ({
  composeHostServices: () => ({}),
}));

vi.mock("./desktopAppShell", () => ({
  setComputerUseThreads: vi.fn<(threadIds: readonly string[]) => void>(),
}));
vi.mock("./safeStorageHealth", () => ({
  safeStorageHealth: () => ({ kind: "healthy" }),
}));
vi.mock("./desktopAppState", () => ({
  desktopApp: {},
  requirePoracodePaths: () => ({ baseDir: "/tmp/poracode-host-services-test" }),
}));
vi.mock("@/shared/host/sharedSettingsFile", () => ({
  readSharedSettingsFile: vi.fn<() => void>(),
}));
vi.mock("@/shared/host/browser/external/chromeNativeHost", () => ({
  chromeNativeHostEnabled: () => false,
}));
vi.mock("./desktopAppWindows", () => ({
  ensureMainWindow: vi.fn<() => void>(),
  focusBrowserExtractWindow: vi.fn<() => void>(),
}));

vi.mock(import("node:fs"), async (importOriginal) => ({
  ...(await importOriginal()),
  existsSync: (path) => String(path).endsWith("manifest.json"),
}));

import {
  createDesktopHostServices,
  resolvePreassembledSshRuntimeArchiveDir,
} from "./desktopAppHostServices";

it("ignores a leftover SSH release archive in a development checkout", () => {
  expect(resolvePreassembledSshRuntimeArchiveDir()).toBeUndefined();
});

describe("desktop computer-use exit", () => {
  beforeEach(() => {
    hoisted.overlayOptions = null;
    vi.clearAllMocks();
  });

  it("cancels computer-use calls in hostd without interrupting any agent thread", async () => {
    const backendCall = vi.fn<() => Promise<void>>().mockResolvedValue();
    const callService = vi.fn<() => Promise<null>>().mockResolvedValue(null);
    const root = "/tmp/poracode-host-services-test";
    await createDesktopHostServices({
      paths: resolvePoracodePaths(root),
      dirs: {
        mainBundleDir: root,
        supervisorPath: root,
        backendHostPath: root,
        wslHelpersDir: root,
        bundledSkillsDir: root,
        bundledPluginsDir: root,
        agentPluginsDir: root,
        computerUseHelperRoot: root,
      },
      shellState: {} as DesktopHostServicesDeps["shellState"],
      backendHost: {
        call: backendCall,
        callService,
      } as unknown as DesktopHostServicesDeps["backendHost"],
    });

    expect(hoisted.overlayOptions).not.toBeNull();
    hoisted.overlayOptions?.onExit(["thread-1", "thread-2"]);

    expect(callService).toHaveBeenCalledExactlyOnceWith("interruptComputerUse", {
      threadIds: ["thread-1", "thread-2"],
    });
    expect(backendCall).not.toHaveBeenCalled();
  });
});
