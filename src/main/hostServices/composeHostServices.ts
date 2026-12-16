import type { ManagedLoopbackBootstrap } from "@/shared/managedLoopback";
// One host-service composition for both authorities (V5 plan 1.1 / finding
// H3): the desktop app and the standalone server construct the SAME
// Electron-free host services through this module — SSH environments, the
// external-Chrome bridge plus its `chrome` MCP ingress, and the computer-use
// MCP ingress. Only the parts that genuinely need Electron (the
// WebContentsView browser panel, its `browser` MCP ingress, and the
// computer-use desktop overlay hooks) arrive through the optional
// `nativeShell` parameter, so a headless composition simply passes none.
//
// Schedule wiring is intentionally absent here: both authorities already
// compose `ScheduleService` identically inside their backend runtime
// (`BackendDurableServices` — the desktop forks it inside backendHost.cjs,
// the standalone server constructs it in-process in
// `headlessRemoteComposition`), so no desktop-only schedule composition ever
// existed to extract.
//
// The composed services also declare the host's service capabilities (V5
// plan 1.2): the describe builders on both sides publish
// {@link ComposedHostServices.capabilities} verbatim so clients negotiate
// availability instead of inferring it from the host mode.

import { join } from "node:path";
import { AgentVisionService } from "./AgentVisionService";
import type { HostServiceCapabilities } from "@/shared/hostControlProtocol";
import type { SharedSettings } from "@/shared/settings";
import { joinRuntimeShutdown } from "@/shared/joinRuntimeShutdown";
import { NativeShellListeners } from "@/shared/host/nativeShellListeners";
import type { ShellListenerControl } from "@/shared/host/remote/managedListener";
// Direct submodule imports, never the ../browser or ../computer-use barrels:
// the standalone server bundles this module, and the barrels re-export
// Electron-only pieces (BrowserPanelManager, the desktop overlay, the wake
// lock), which would drag `electron` into the server bundle.
import { ChromeBridgeServer } from "@/main/browser-host/external/ChromeBridgeServer";
import {
  chromeNativeHostDir,
  registerChromeNativeHost,
} from "@/shared/host/browser/external/chromeNativeHost";
import { resolveChromeSidebarExtensionIds } from "@/shared/chromeSidebarProtocol";
import { ChromeMcpIngress } from "@/main/browser-host/external/ChromeMcpIngress";
import type { BrowserMcpIngress, BrowserPanelManager } from "@/shared/host/browser/types";
import {
  ComputerUseMcpIngress,
  type ComputerUseActivityEvent,
} from "@/main/computer-use-host/ComputerUseMcpIngress";
import type { PooledMcpIdentityResolver } from "./StreamableHttpMcpIngress";
import { isComputerUseBackendAvailable } from "@/shared/host/computer-use/drivers";
import { resolveLockedComputerUseResourcesDir } from "@/main/computer-use-host/lockedUse/constants";
import { LockedComputerUseService } from "@/main/computer-use-host/lockedUse/LockedComputerUseService";
import { createLockedUseAuditWriter } from "@/main/computer-use-host/lockedUse/lockedUseAudit";
import { SshConnectionManager } from "@/main/ssh-host/SshConnectionManager";

export interface HostServicesCore {
  /** Owned profile root: SSH runtime cache + the Chrome bridge pairing file. */
  readonly baseDir: string;
  readonly getChatBootstrap?: () => Promise<ManagedLoopbackBootstrap | null>;
  readonly resolvePooledIdentity?: PooledMcpIdentityResolver;
  /**
   * Publish the Chrome bridge token through the per-user native messaging
   * host and (re)register that host with installed Chromium browsers. Only
   * production hosts set this: it writes into the user's browser profiles.
   */
  readonly chromeNativeHost?: { readonly homeDir: string };
  /** Current shared settings (browser allow gates are re-read on demand). */
  readonly getSharedSettings: () => SharedSettings;
  /**
   * SSH runtime staging inputs. `null` declares the host ships no SSH
   * environments at all (capability `ssh: false`); when set, staging failures
   * surface loudly on the first connect, never at composition time.
   */
  readonly ssh: {
    readonly mainBundleDir: string;
    readonly agentPluginsDir: string;
    readonly wslHelpersDir: string;
    readonly bundledSkillsDir?: string;
    readonly bundledPluginsDir?: string;
  } | null;
  /**
   * All platforms require a staged native helper. Null disables Computer Use.
   */
  readonly computerUse: {
    readonly helperRootDir: string;
    readonly stateDir: string;
    /**
     * Locked Computer Use installer folder. Defaults to the
     * `locked-computer-use` sibling of `helperRootDir`, which matches the
     * packaged, development, and standalone layouts.
     */
    readonly lockedUseResourcesDir?: string;
  } | null;
  /**
   * Declared custody/gateway facts the composition does not construct itself:
   * OS-backed secret sealing (safeStorage) and the raw port-forward gateway
   * that lives beside the remote server. Hosts declare what they own; the
   * describe payload publishes them verbatim.
   */
  readonly nativeSecrets: boolean;
  readonly portForward: boolean;
  /** Electron auto-updater / install-update surface. */
  readonly autoUpdate: boolean;
  /** OS notification surface (`notify-user` / Notification API). */
  readonly osNotifications: boolean;
}

/**
 * The Electron-shell-owned parts of the host services. The desktop caller
 * constructs these (they need BrowserWindow / WebContentsView / wake locks)
 * and hands them in; a headless composition passes no `nativeShell` at all.
 */
export interface NativeShellHostServices {
  readonly listeners: ShellListenerControl;
  /** Embedded-browser MCP ingress; the WebContentsView panel stays caller-owned. */
  readonly browserMcpIngress: BrowserMcpIngress;
  readonly browserPanelManager: BrowserPanelManager;
  /**
   * Computer-use desktop overlay hooks. The overlay window itself stays
   * caller-owned; the composed ingress only forwards activity to it.
   */
  readonly computerUse?: {
    onActivity(event: ComputerUseActivityEvent): void;
  };
}

export interface ComposedHostServices {
  readonly agentVision: AgentVisionService;
  /** Null when the host declared no SSH inputs (capability `ssh: false`). */
  readonly sshConnectionManager: SshConnectionManager | null;
  readonly chromeBridgeServer: ChromeBridgeServer;
  readonly chromeMcpIngress: ChromeMcpIngress;
  /** Null without `nativeShell` — the embedded browser is shell-owned. */
  readonly browserMcpIngress: BrowserMcpIngress | null;
  readonly computerUseMcpIngress: ComputerUseMcpIngress | null;
  /**
   * Locked Computer Use status and installer (macOS). Null when the host
   * composes no computer use. Install/uninstall are exposed to clients only
   * through the desktop shell's local IPC.
   */
  readonly lockedComputerUse: LockedComputerUseService | null;
  /**
   * Turn start/end per thread from supervisor thread state (`working` or
   * `launching` is active). Both hosts feed it so a locked-use session ends
   * with its turn, including stop and interrupt.
   */
  observeThreadActivity(threadId: string, active: boolean): void;
  /** Supervisor restart: no turn is running any more. */
  resetThreadActivity(): void;
  /** Host-declared service capabilities for the describe payload (V5 1.2). */
  readonly capabilities: HostServiceCapabilities;
  /**
   * URL/token env the supervisor needs to reach the composed MCP ingresses.
   * Desktop and standalone hosts merge this into their supervisor launch env
   * alike; info is absent (and env omitted) until an ingress has started.
   */
  supervisorExtraEnv(): Record<string, string>;
  /** Mirror the shared browser eval/data-access gates onto the ingresses. */
  applyBrowserAllowFlags(settings?: SharedSettings): void;
  /**
   * Resolves once the MCP ingresses have settled their start attempts
   * (failures are logged, never thrown — startup continues degraded exactly
   * like the desktop always has). The Chrome bridge connection listener is
   * kicked at composition time and deliberately not awaited.
   */
  start(): Promise<void>;
  /**
   * Disposes the composed MCP ingresses and the Chrome bridge. The SSH
   * manager is intentionally NOT disposed here: each host joins it at its
   * own shutdown point (the desktop disposes it with the backend child, the
   * standalone server disposes it with its own runtime join).
   */
  dispose(): Promise<void>;
}

export function composeHostServices(
  core: HostServicesCore,
  nativeShell?: NativeShellHostServices,
): ComposedHostServices {
  const agentVision = new AgentVisionService();
  const sshConnectionManager = core.ssh
    ? new SshConnectionManager({
        mainBundleDir: core.ssh.mainBundleDir,
        agentPluginsDir: core.ssh.agentPluginsDir,
        wslHelpersDir: core.ssh.wslHelpersDir,
        ...(core.ssh.bundledSkillsDir ? { bundledSkillsDir: core.ssh.bundledSkillsDir } : {}),
        ...(core.ssh.bundledPluginsDir ? { bundledPluginsDir: core.ssh.bundledPluginsDir } : {}),
        cacheDir: join(core.baseDir, "ssh-runtime-bundles"),
      })
    : null;

  const nativeHostDir = core.chromeNativeHost
    ? chromeNativeHostDir(core.chromeNativeHost.homeDir)
    : undefined;
  const fallbackListeners = nativeShell?.listeners ? null : new NativeShellListeners();
  const listenerScope = nativeShell?.listeners ?? fallbackListeners!;
  const chromeBridgeServer = new ChromeBridgeServer({
    listenerScope,
    pairingFilePath: join(core.baseDir, "chrome-bridge.json"),
    ...(core.getChatBootstrap ? { getChatBootstrap: core.getChatBootstrap } : {}),
    ...(nativeHostDir ? { nativeHostDir } : {}),
  });
  const chromeMcpIngress = new ChromeMcpIngress(listenerScope);
  chromeMcpIngress.setAgentVision(agentVision);
  chromeMcpIngress.setConnectionAccessor(() => chromeBridgeServer.getConnection());
  if (core.resolvePooledIdentity) {
    chromeMcpIngress.setResolvePooledIdentity(core.resolvePooledIdentity);
  }

  const browserMcpIngress = nativeShell?.browserMcpIngress ?? null;
  browserMcpIngress?.setAgentVision?.(agentVision);
  if (core.resolvePooledIdentity) {
    browserMcpIngress?.setResolvePooledIdentity?.(core.resolvePooledIdentity);
  }
  if (nativeShell) {
    browserMcpIngress?.setManagerAccessor(() => nativeShell.browserPanelManager);
  }

  // Never advertise tools or inject agent tokens without a native backend.
  const computerUseSupported =
    core.computerUse !== null && isComputerUseBackendAvailable(core.computerUse.helperRootDir);
  const overlayHooks = nativeShell?.computerUse;
  // The setting is re-read at most every couple of seconds: the gate runs
  // before every Computer Use tool call, and on the desktop the read parses
  // the settings file.
  let lockedUseSetting: { value: boolean; dimDisplay: boolean; at: number } | null = null;
  const isLockedUseSettingEnabled = (): boolean => {
    const now = Date.now();
    if (lockedUseSetting && now - lockedUseSetting.at < 2_000) return lockedUseSetting.value;
    let value = false;
    let dimDisplay = false;
    try {
      const settings = core.getSharedSettings();
      value = settings.computerUseLockedUse === true;
      dimDisplay = settings.computerUseLockedUseDimDisplay === true;
    } catch {
      value = false;
    }
    lockedUseSetting = { value, dimDisplay, at: now };
    return value;
  };
  let lockedComputerUse: LockedComputerUseService | null = null;
  const computerUseMcpIngress =
    computerUseSupported && core.computerUse
      ? new ComputerUseMcpIngress({
          listenerScope,
          vision: agentVision,
          ...(core.resolvePooledIdentity
            ? { resolvePooledIdentity: core.resolvePooledIdentity }
            : {}),
          lockedUse: {
            isSettingEnabled: isLockedUseSettingEnabled,
            shouldDimDisplay: () => {
              isLockedUseSettingEnabled();
              return lockedUseSetting?.dimDisplay === true;
            },
            isInstalled: async () => (await lockedComputerUse?.isInstalledCached()) === true,
            audit: createLockedUseAuditWriter(core.computerUse.stateDir),
          },
          driverOptions: {
            helperRootDir: core.computerUse.helperRootDir,
            stateDir: core.computerUse.stateDir,
            warn: (message) => console.warn(`[poracode] ${message}`),
          },
          ...(overlayHooks
            ? {
                onActivity: (event: ComputerUseActivityEvent) => overlayHooks.onActivity(event),
              }
            : {}),
        })
      : null;

  if (computerUseMcpIngress && core.computerUse) {
    lockedComputerUse = new LockedComputerUseService({
      resourcesDir:
        core.computerUse.lockedUseResourcesDir ??
        resolveLockedComputerUseResourcesDir(core.computerUse.helperRootDir),
      helperStatus: () => computerUseMcpIngress.lockedUseStatus(),
      beforeUninstall: () => computerUseMcpIngress.setLockedUseSetting(false),
    });
  }

  const capabilities: HostServiceCapabilities = {
    ssh: sshConnectionManager !== null,
    browserPanel: nativeShell !== undefined,
    chromeBridge: true,
    computerUse: computerUseMcpIngress !== null,
    nativeSecrets: core.nativeSecrets,
    portForward: core.portForward,
    autoUpdate: core.autoUpdate,
    osNotifications: core.osNotifications,
  };

  const applyBrowserAllowFlags = (settings?: SharedSettings): void => {
    let lockedUseEnabled = false;
    let dimDisplay = false;
    let allowEval = false;
    let allowDataAccess = false;
    try {
      const s = settings ?? core.getSharedSettings();
      lockedUseEnabled = s.computerUseLockedUse === true;
      dimDisplay = s.computerUseLockedUseDimDisplay === true;
      allowEval = s.browser?.allowEval === true;
      allowDataAccess = s.browser?.allowDataAccess === true;
    } catch {
      allowEval = false;
      allowDataAccess = false;
    }
    lockedUseSetting = { value: lockedUseEnabled, dimDisplay, at: Date.now() };
    void computerUseMcpIngress?.setLockedUseSetting(lockedUseEnabled);
    // The embedded browser and the external Chrome bridge share the same
    // eval / data-access gates from browser settings.
    browserMcpIngress?.setAllowEval(allowEval);
    browserMcpIngress?.setAllowDataAccess(allowDataAccess);
    chromeMcpIngress.setAllowEval(allowEval);
    chromeMcpIngress.setAllowDataAccess(allowDataAccess);
  };
  // Prime the gates from current settings at composition time, exactly like
  // the desktop always primed them before the first ingress start.
  applyBrowserAllowFlags();

  const startSettled = Promise.all([
    browserMcpIngress
      ? browserMcpIngress.start().catch((err) => {
          console.error("[poracode] browser MCP ingress failed to start:", err);
          return null;
        })
      : Promise.resolve(null),
    chromeMcpIngress.start().catch((err) => {
      console.error("[poracode] chrome MCP ingress failed to start:", err);
      return null;
    }),
    computerUseMcpIngress
      ? computerUseMcpIngress.start().catch((err) => {
          console.error("[poracode] computer use MCP ingress failed to start:", err);
          return null;
        })
      : Promise.resolve(null),
  ]);
  // The bridge's localhost WS listener is fire-and-forget on the desktop, so
  // it stays fire-and-forget here: agents reach it through the chrome MCP
  // ingress, which retries its connection accessor lazily.
  void chromeBridgeServer.start().catch((err) => {
    console.error("[poracode] chrome bridge server failed to start:", err);
  });
  if (core.chromeNativeHost && nativeHostDir) {
    // Re-rendered on every start so a moved or updated app repairs the
    // launcher; Electron runs it as plain Node, never as a second app window.
    const homeDir = core.chromeNativeHost.homeDir;
    void Promise.resolve()
      .then(() =>
        registerChromeNativeHost({
          hostDir: nativeHostDir,
          homeDir,
          platform: process.platform,
          env: process.env,
          extensionIds: resolveChromeSidebarExtensionIds(process.env),
        }),
      )
      .catch((err) => {
        console.error("[poracode] chrome native host registration failed:", err);
      });
  }

  let disposal: Promise<void> | null = null;

  return {
    agentVision,
    sshConnectionManager,
    chromeBridgeServer,
    chromeMcpIngress,
    browserMcpIngress,
    computerUseMcpIngress,
    lockedComputerUse,
    observeThreadActivity: (threadId, active) => {
      computerUseMcpIngress?.setThreadTurnActive(threadId, active);
    },
    resetThreadActivity: () => {
      computerUseMcpIngress?.resetThreadTurns();
    },
    capabilities,
    supervisorExtraEnv: () => {
      const env: Record<string, string> = {};
      const browserInfo = browserMcpIngress?.getInfo();
      if (browserInfo) {
        env.PORACODE_BROWSER_MCP_URL = browserInfo.url;
        env.PORACODE_BROWSER_MCP_TOKEN = browserInfo.token;
      }
      const chromeInfo = chromeMcpIngress.getInfo();
      if (chromeInfo) {
        env.PORACODE_CHROME_MCP_URL = chromeInfo.url;
        env.PORACODE_CHROME_MCP_TOKEN = chromeInfo.token;
      }
      const computerUseInfo = computerUseMcpIngress?.getInfo();
      if (computerUseInfo) {
        env.PORACODE_COMPUTER_USE_MCP_URL = computerUseInfo.url;
        env.PORACODE_COMPUTER_USE_MCP_TOKEN = computerUseInfo.token;
      }
      return env;
    },
    applyBrowserAllowFlags,
    start: () => startSettled.then(() => undefined),
    dispose: () => {
      agentVision.dispose();
      disposal ??= (async () => {
        try {
          await joinRuntimeShutdown(
            [
              () => browserMcpIngress?.dispose(),
              () => computerUseMcpIngress?.dispose(),
              () => chromeMcpIngress.dispose(),
              () => chromeBridgeServer.dispose(),
            ],
            "Host service shutdown did not complete cleanly.",
          );
        } finally {
          await (nativeShell?.listeners ?? fallbackListeners)?.close();
        }
      })();
      return disposal;
    },
  };
}
