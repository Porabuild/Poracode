import "./sidebar/installTransportPolicy";
import { isChatSidebarSurface } from "./clientSurface";
import {
  installAttachedElectronClientRuntime,
  installBrowserClientRuntime,
  installElectronClientRuntime,
  resolveElectronAttachBootstrap,
  startDesktopLoopbackEventIntake,
} from "./clientRuntime";
import { installManagedParentRuntime } from "./state/remoteServers/managedParentRuntime";
import { msg } from "@lingui/core/macro";
import { normalizePairingEndpoint, parsePairingUrlParts } from "@/shared/remote/pairingUrl";
import {
  pairingFingerprint,
  shouldSkipDuplicateFingerprint,
} from "@/shared/remote/contract/pairingMachine";
import { friendlyError } from "@/shared/messages";
import { initializeAdaptiveLayout } from "./adaptiveLayout";

initializeAdaptiveLayout();

/**
 * Duplicate candidate policy (spec `consumedSet`): process-lifetime set of
 * applied pairing fingerprints over the same host+credential material the raw
 * key used, as a non-secret digest. A failed pair releases its fingerprint so
 * the retry action can re-pair.
 */
const consumedPairingFingerprints = new Set<string>();

async function pairBrowserDesktopFromUrl(href: string): Promise<unknown> {
  const pairing = parsePairingUrlParts(href);
  if (!pairing) return null;
  const digest = pairingFingerprint(pairing.host ?? pairing.url.origin, pairing.token);
  if (shouldSkipDuplicateFingerprint(digest, consumedPairingFingerprints)) return null;
  // The digest is never empty, so recording it directly is exactly the spec's
  // `afterFingerprintConsumed` bookkeeping.
  consumedPairingFingerprints.add(digest);

  try {
    const [{ useRemoteServersStore }, { useAppStore }] = await Promise.all([
      import("./state/remoteServersStore"),
      import("./state/appStore"),
    ]);
    await Promise.all([
      !useRemoteServersStore.persist.hasHydrated() && useRemoteServersStore.persist.rehydrate(),
      !useAppStore.persist.hasHydrated() && useAppStore.persist.rehydrate(),
    ]);
    const record = await useRemoteServersStore.getState().pairServer({
      endpoint: normalizePairingEndpoint(pairing.host ?? pairing.url.toString()),
      token: href,
    });
    return record;
  } catch (error) {
    consumedPairingFingerprints.delete(digest);
    throw error;
  }
}

// Consume the fragment synchronously, including same-document navigations.
// A retry keeps its original endpoint and certificate assertion in memory.
let closePairingNotice: (() => void) | undefined;
async function showBrowserPairing(href: string): Promise<void> {
  const [{ toast }, { i18n }] = await Promise.all([import("@heroui/react"), import("./i18n/i18n")]);
  closePairingNotice?.();
  closePairingNotice = undefined;
  const toastKey = toast.info(i18n._(msg`Connecting to host…`), { isLoading: true, timeout: 0 });
  try {
    const record = await pairBrowserDesktopFromUrl(href);
    if (record) {
      const url = new URL(href);
      url.hash = "";
      if (url.searchParams.has("host") && window.location.href === url.href) {
        url.searchParams.delete("host");
        window.history.replaceState(window.history.state, "", url);
      }
      toast.success(i18n._(msg`Connected`));
    }
  } catch (error) {
    const key = toast.danger(friendlyError(error), {
      actionProps: {
        children: i18n._(msg`Retry`),
        onPress: () => queuePairing(href),
      },
      timeout: 0,
    });
    closePairingNotice = () => toast.close(key);
  } finally {
    toast.close(toastKey);
  }
}

let ready = false;
let pairing = false;
let pendingLink = "";
function queuePairing(href: string) {
  pendingLink = href;
  if (!ready || pairing) return;
  pairing = true;
  pendingLink = "";
  void showBrowserPairing(href).finally(() => {
    pairing = false;
    if (pendingLink) queuePairing(pendingLink);
  });
}

function consumePairingLink() {
  const url = new URL(window.location.href);
  if (!new URLSearchParams(url.hash.slice(1)).has("token")) return;
  const href = url.href;
  url.hash = "";
  window.history.replaceState(window.history.state, "", url);
  if (parsePairingUrlParts(href)) queuePairing(href);
}

if (window.poracodeHost) {
  // Inert module evaluation (it only defines lazy accessors) — start loading it
  // while the attach selection and runtime installs run, then join before the
  // app module needs it.
  const bridgeModulePromise = import("./bridge");
  // Malformed attach info (present getter that threw/rejected or returned an
  // invalid payload) throws out of the selection: fail closed with the
  // existing boot-failure path, never the managed runtime. Absence or
  // explicit null selects managed and preserves older preload compatibility.
  let selection: Awaited<ReturnType<typeof resolveElectronAttachBootstrap>>;
  try {
    selection = await resolveElectronAttachBootstrap(window.poracodeHost);
  } catch (error) {
    console.error("[renderer-bootstrap] standalone owner attach failed:", error);
    throw error;
  }
  if (selection.kind === "attached") {
    const standaloneAttach = selection.attach;
    // Electron as a client of the already-running headless owner: boot the
    // existing remote stack (RemoteDesktopClient over the bridge-2 utility
    // process) against the authenticated endpoint, then pair via the existing
    // owner control + OAuth. No local backend fork, lease, or key init comes
    // from this path. Failures here stay local to bootstrap (console) and
    // never start another authority; without attach info the managed path
    // below is unchanged.
    installAttachedElectronClientRuntime(window.poracodeHost, standaloneAttach);
    try {
      const [{ useRemoteServersStore }, { useAppStore }] = await Promise.all([
        import("./state/remoteServersStore"),
        import("./state/appStore"),
      ]);
      await Promise.all([
        useRemoteServersStore.persist.rehydrate(),
        useAppStore.persist.rehydrate(),
      ]);
      await useRemoteServersStore.getState().ensureStandaloneOwner(standaloneAttach);
    } catch (error) {
      console.error("[renderer-bootstrap] standalone owner attach failed:", error);
    }
  } else {
    installElectronClientRuntime(window.poracodeHost);
    // V5 plan 2.5 / V6 B.6: the co-located remote server is the event
    // data plane. Fire-and-forget; discovery retries until it is up.
    // The managed-parent subscription keeps persisted children aligned with
    // the live loopback authority (reconnect on publish, offline on clear).
    installManagedParentRuntime();
    // Load the managed settings consumers only after the Electron runtime is
    // installed. Both module graphs reach sharedSettingsStore during
    // evaluation, whose initial read needs readBridge()/readClientRuntime;
    // static imports evaluated them during module boot before the runtime
    // existed and refused cold-start settings write authority.
    const [{ installManagedRootCatalogRuntime }, { installManagedExperimentAuthorityRuntime }] =
      await Promise.all([
        import("./state/managedRootCatalog/rootCatalogAdapter"),
        import("./state/managedRootCatalog/rootExperimentAuthority"),
      ]);
    // B4: the root catalog is a bounded projection of the co-located server,
    // driven by the same loopback client. Installed before intake start so the
    // activation that paints the shell is observed.
    installManagedRootCatalogRuntime();
    // The experiment store is a memory-only projection of the co-located
    // host's canonical experiment authority; installed before intake start so
    // the first activation hydrates it.
    installManagedExperimentAuthorityRuntime();
    void startDesktopLoopbackEventIntake();
  }
  const { readBridge } = await bridgeModulePromise;
  window.poracode = readBridge();
} else {
  window.addEventListener("hashchange", consumePairingLink);
  consumePairingLink();
  const { installRemoteBridge } = await import("./browser/remoteBridge");
  installRemoteBridge({ hostSettingsWriteThrough: !isChatSidebarSurface() });
  if (!window.poracode) throw new Error("Browser client bridge failed to initialize.");
  installBrowserClientRuntime(window.poracode);
}

await import("./main");

if (!window.poracodeHost) {
  ready = true;
  if (pendingLink) queuePairing(pendingLink);
  // The inline build-target check lets the extension build drop the PWA
  // service worker chunk; the extension never installs one.
  if (import.meta.env.VITE_PORACODE_BUILD_TARGET !== "extension" && !isChatSidebarSurface())
    void import("./pwa/registerServiceWorker").then(({ registerCanonicalServiceWorker }) => {
      registerCanonicalServiceWorker();
    });
}
