import { join } from "node:path";
import { AgentVisionService } from "./AgentVisionService";
import type { HostServiceCapabilities } from "@/shared/hostControlProtocol";
import type { SharedSettings } from "@/shared/settings";
import { joinRuntimeShutdown } from "@/shared/joinRuntimeShutdown";
import { NativeShellListeners } from "@/shared/host/nativeShellListeners";
import type { ShellListenerControl } from "@/shared/host/remote/managedListener";
// Direct submodule imports, never the ../browser barrel: tests and headless
// paths should not drag Electron WebContentsView modules into the graph.
import { ChromeBridgeServer } from "@/main/browser-host/external/ChromeBridgeServer";
import {
  chromeNativeHostDir,
  registerChromeNativeHost,
} from "@/shared/host/browser/external/chromeNativeHost";
import { resolveChromeSidebarExtensionIds } from "@/shared/chromeSidebarProtocol";
import { ChromeMcpIngress } from "@/main/browser-host/external/ChromeMcpIngress";
import type { BrowserMcpIngress, BrowserPanelManager } from "@/shared/host/browser/types";
import type { PooledMcpIdentityResolver } from "./StreamableHttpMcpIngress";

export interface HostServicesCore {
  /** Owned profile root: Chrome bridge pairing file. */
  readonly baseDir: string;
  readonly getChatBootstrap?: () => Promise<ManagedLoopbackBootstrap | null>;
  readonly resolvePooledIdentity?: PooledMcpIdentityResolver;
  /**
   * Publish the Chrome bridge token through the per-user native messaging
   * host and (re)register that host with installed Chromium browsers. Only
   * production hosts set this: it writes into the user's browser profiles.
   */
  readonly chromeNativeHost?: {
    readonly homeDir: string;
    /** Verified experimental host, read when registration runs. */
    readonly selectedBinary?: () => string | undefined;
  };
  /** Current shared settings (browser allow gates are re-read on demand). */
  readonly getSharedSettings: () => SharedSettings;
  /** Whether the bundled Computer Use native helper is available (`poracode-hostd` owns the ingress). */
  readonly computerUseAvailable?: boolean;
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
}

export interface ComposedHostServices {
  readonly listeners: ShellListenerControl;
  readonly agentVision: AgentVisionService;
  readonly chromeBridgeServer: ChromeBridgeServer;
  readonly chromeMcpIngress: ChromeMcpIngress;
  /** Null without `nativeShell` — the embedded browser is shell-owned. */
  readonly browserMcpIngress: BrowserMcpIngress | null;
  /** Host-declared service capabilities for the describe payload (V5 1.2). */
  readonly capabilities: HostServiceCapabilities;
  /**
   * URL/token env the supervisor needs to reach the composed MCP ingresses.
   * Info is absent (and env omitted) until an ingress has started.
   */
  supervisorExtraEnv(): Record<string, string>;
  /** Mirror the shared browser eval/data-access gates onto the ingresses. */
  applyBrowserAllowFlags(settings?: SharedSettings): void;
  /**
   * Resolves once the MCP ingresses have settled their start attempts
   * (failures are logged, never thrown — startup continues degraded).
   */
  start(): Promise<void>;
  /**
   * Disposes the composed MCP ingresses and the Chrome bridge.
   */
  dispose(adoption?: { dispose(): Promise<void> } | null): Promise<void>;
}

import type { ManagedLoopbackBootstrap } from "@/shared/managedLoopback";

export function composeHostServices(
  core: HostServicesCore,
  nativeShell?: NativeShellHostServices,
): ComposedHostServices {
  const agentVision = new AgentVisionService();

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

  const capabilities: HostServiceCapabilities = {
    ssh: false,
    browserPanel: nativeShell !== undefined,
    chromeBridge: true,
    computerUse: core.computerUseAvailable === true,
    nativeSecrets: core.nativeSecrets,
    portForward: core.portForward,
    autoUpdate: core.autoUpdate,
    osNotifications: core.osNotifications,
  };

  const applyBrowserAllowFlags = (settings?: SharedSettings): void => {
    let allowEval = false;
    let allowDataAccess = false;
    let browserDisabled = true;
    let chromeDisabled = true;
    let browserTools: readonly string[] = [];
    let chromeTools: readonly string[] = [];
    try {
      const s = settings ?? core.getSharedSettings();
      allowEval = s.browser?.allowEval === true;
      allowDataAccess = s.browser?.allowDataAccess === true;
      browserDisabled = s.disabledBuiltInMcpServers?.browser === true;
      chromeDisabled = s.disabledBuiltInMcpServers?.chrome === true;
      browserTools = s.disabledBuiltInMcpTools?.browser ?? [];
      chromeTools = s.disabledBuiltInMcpTools?.chrome ?? [];
    } catch {
      allowEval = false;
      allowDataAccess = false;
    }
    // The embedded browser and the external Chrome bridge share the same
    // eval / data-access gates from browser settings.
    browserMcpIngress?.setToolRestrictions(browserDisabled, browserTools);
    chromeMcpIngress.setToolRestrictions(chromeDisabled, chromeTools);
    browserMcpIngress?.setAllowEval(allowEval);
    browserMcpIngress?.setAllowDataAccess(allowDataAccess);
    chromeMcpIngress.setAllowEval(allowEval);
    chromeMcpIngress.setAllowDataAccess(allowDataAccess);
  };
  // Prime the gates from current settings at composition time, before the first ingress start.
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
  ]);
  void chromeBridgeServer.start().catch((err) => {
    console.error("[poracode] chrome bridge server failed to start:", err);
  });
  if (core.chromeNativeHost && nativeHostDir) {
    const { homeDir, selectedBinary } = core.chromeNativeHost;
    void Promise.resolve()
      .then(() => {
        const binaryPath = selectedBinary?.();
        return registerChromeNativeHost({
          hostDir: nativeHostDir,
          homeDir,
          platform: process.platform,
          env: process.env,
          extensionIds: resolveChromeSidebarExtensionIds(process.env),
          ...(binaryPath ? { binaryPath } : {}),
        });
      })
      .catch((err) => {
        console.error("[poracode] chrome native host registration failed:", err);
      });
  }

  let disposal: Promise<void> | null = null;

  return {
    listeners: listenerScope,
    agentVision,
    chromeBridgeServer,
    chromeMcpIngress,
    browserMcpIngress,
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
      return env;
    },
    applyBrowserAllowFlags,
    start: () => startSettled.then(() => undefined),
    dispose: (adoption) => {
      agentVision.dispose();
      disposal ??= (async () => {
        try {
          await joinRuntimeShutdown(
            [
              () => browserMcpIngress?.dispose(),
              () => chromeMcpIngress.dispose(),
              () => chromeBridgeServer.dispose(),
              () => adoption?.dispose(),
            ],
            "Host service shutdown did not complete cleanly.",
          );
        } finally {
          await listenerScope.close();
        }
      })();
      return disposal;
    },
  };
}
