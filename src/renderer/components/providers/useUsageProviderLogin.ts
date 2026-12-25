import { useState } from "react";
import { isRemoteSession, readBridge } from "@/renderer/bridge";
import { usePanelStore } from "@/renderer/state/panelStore";
import { useProviderUsage } from "@/renderer/state/providerUsageStore";
import {
  useHasStoredSession,
  useUsageLoginStateStore,
} from "@/renderer/state/usageLoginStateStore";
import { refreshAndMergeProviderUsage } from "./refreshProviderUsageSnapshot";
import {
  needsBrowserSessionForUsage,
  browserSessionAddsDetails,
  supportsApiKeyLogin,
  supportsBrowserLogin,
  supportsBrowserBalance,
} from "./usageProviders";

/**
 * Sign-in / sign-out flow for a usage provider, shared by the usage panel card
 * and the Settings → Usage rows so both surfaces behave identically (browser
 * overlay capture, API-key paste, and persistent stored-session sync). Reads the
 * live snapshot to decide whether a "Sign in" affordance is warranted.
 *
 * Only the credentials the usage collector itself consumes (a browser cookie
 * session or a pasted API key) are offered here. The agent CLI's own login is a
 * different credential and lives with the agent install UI, not the usage box.
 */
export function useUsageProviderLogin(id: string) {
  const snapshot = useProviderUsage(id);
  const hasStoredSession = useHasStoredSession(id);
  const [signingIn, setSigningIn] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const [apiKey, setApiKey] = useState("");
  const isRemote = isRemoteSession();

  const isApiKeyLogin = supportsApiKeyLogin(id);
  const isBalance = supportsBrowserBalance(id);
  const needsBalance =
    isBalance && (snapshot?.status === "auth-missing" || snapshot?.status === "unsupported");
  const isBrowserLogin =
    supportsBrowserLogin(id) && (!isBalance || needsBalance || hasStoredSession);
  const supportsLogin = !isRemote && (isBrowserLogin || isApiKeyLogin);
  const optionalBrowserSession = browserSessionAddsDetails(id);
  // For an optional-details provider the snapshot's status describes its primary
  // source (e.g. a signed-out CLI), not the browser link, so it cannot stand in
  // for a rejected browser session.
  const sessionRejected = snapshot?.status === "auth-missing" && !optionalBrowserSession;
  // Some providers offer an optional browser source for billing or for meters
  // their primary credential does not expose. Keep that action available.
  const needsDetailsSession = isBalance ? needsBalance : optionalBrowserSession && !snapshot?.cost;
  const needsUsageSession =
    !hasStoredSession &&
    needsBrowserSessionForUsage(id) &&
    snapshot?.status === "ok" &&
    snapshot.windows.length === 0;
  const canSignIn =
    supportsLogin &&
    (snapshot?.status !== "ok" || needsUsageSession || needsDetailsSession) &&
    (!hasStoredSession || sessionRejected || needsDetailsSession);
  const canBrowserSignIn = canSignIn && isBrowserLogin;
  const canApiKeySignIn = canSignIn && isApiKeyLogin;
  const canSignOut = supportsLogin && hasStoredSession;
  const handleSignIn = async () => {
    setSigningIn(true);
    // Open the browser-overlay drawer (not maximized) so the login tab renders
    // there. Force-clear maximized in case a prior session left it fullscreen.
    usePanelStore.getState().setBrowserOverlayMaximized(false);
    usePanelStore.getState().setBrowserOverlayOpen(true);

    // Successful capture closes the login tab, which dismisses the overlay when
    // it was the last tab. Treat overlay close as a cancel *signal* only — never
    // as the login outcome — so "Use Session" can still finish sealing the secret
    // and refresh usage afterward. Cancel is a no-op once capture has settled.
    const unsubscribe = usePanelStore.subscribe((state, prev) => {
      if (prev.browserOverlayOpen && !state.browserOverlayOpen) {
        void readBridge()
          .cancelUsageLogin({ providerId: id })
          .catch(() => {});
      }
    });

    try {
      const outcome = await readBridge().startUsageLogin({ providerId: id });
      // Dismiss the overlay once the login completes (no-op if tab cleanup already
      // closed it). Unsubscribe first so this dismiss doesn't re-fire cancel.
      unsubscribe();
      usePanelStore.getState().setBrowserOverlayOpen(false);
      if (!outcome.ok) return;
      // Mark the session stored so the UI reads as signed in immediately,
      // independent of whether the usage fetch below yields displayable data.
      useUsageLoginStateStore.getState().setStored(id, true);
      await refreshAndMergeProviderUsage(id);
    } finally {
      unsubscribe();
      setSigningIn(false);
    }
  };

  const handleSubmitApiKey = async () => {
    const key = apiKey.trim();
    if (!key || signingIn) return;
    setSigningIn(true);
    try {
      const outcome = await readBridge().submitUsageApiKey({ providerId: id, apiKey: key });
      if (!outcome.ok) return;
      setApiKey("");
      useUsageLoginStateStore.getState().setStored(id, true);
      await refreshAndMergeProviderUsage(id);
    } finally {
      setSigningIn(false);
    }
  };

  const handleSignOut = async () => {
    if (signingOut) return;
    setSigningOut(true);
    try {
      await readBridge().clearUsageLogin({ providerId: id });
      useUsageLoginStateStore.getState().setStored(id, false);
      await refreshAndMergeProviderUsage(id);
    } finally {
      setSigningOut(false);
    }
  };

  return {
    supportsLogin,
    refreshBrowserBalance:
      isBalance && !isRemote && hasStoredSession && snapshot?.credits?.capturedAt !== undefined,
    canSignIn,
    canBrowserSignIn,
    canApiKeySignIn,
    canSignOut,
    signingIn,
    signingOut,
    apiKey,
    setApiKey,
    handleSignIn,
    handleSubmitApiKey,
    handleSignOut,
  };
}
