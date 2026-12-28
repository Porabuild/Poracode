// PWA install and launch-context helpers. Importing this module only listens
// for browser events; it never fetches or opens a prompt until the user acts.
function currentWindow() {
  return typeof window !== "undefined" ? window : undefined;
}

export function createInstall(browser = currentWindow()) {
  let deferredPrompt = null;
  let disposed = false;
  const listeners = new Set();

  function emit() {
    for (const listener of [...listeners]) listener();
  }

  function onBeforeInstallPrompt(event) {
    if (disposed || !event) return;
    // Suppress the browser's own mini-infobar so the app can offer install.
    event.preventDefault();
    deferredPrompt = event;
    emit();
  }

  function onAppInstalled() {
    if (disposed) return;
    deferredPrompt = null;
    emit();
  }

  if (browser && typeof browser.addEventListener === "function") {
    browser.addEventListener("beforeinstallprompt", onBeforeInstallPrompt);
    browser.addEventListener("appinstalled", onAppInstalled);
  }

  /** True once the browser has offered an install prompt we can replay once. */
  function canInstall() {
    return !disposed && deferredPrompt !== null;
  }

  /** Replay the captured prompt; resolves true only if the user accepted. */
  async function promptInstall() {
    const prompt = deferredPrompt;
    if (disposed || !prompt) return false;
    // A beforeinstallprompt event is single-use. Clear it before awaiting so
    // concurrent calls cannot prompt twice and a rejected prompt or choice
    // cannot leave a spent event captured.
    deferredPrompt = null;
    emit();
    try {
      if (typeof prompt.prompt !== "function") return false;
      await prompt.prompt();
      const choice = await prompt.userChoice;
      return choice?.outcome === "accepted";
    } catch {
      return false;
    }
  }

  function subscribeCanInstall(listener) {
    if (disposed) return () => {};
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    deferredPrompt = null;
    listeners.clear();
    if (browser && typeof browser.removeEventListener === "function") {
      browser.removeEventListener("beforeinstallprompt", onBeforeInstallPrompt);
      browser.removeEventListener("appinstalled", onAppInstalled);
    }
  }

  return { canInstall, promptInstall, subscribeCanInstall, dispose };
}

export const { canInstall, promptInstall, subscribeCanInstall } = createInstall();

/** The app is running as an installed PWA (home-screen / standalone window). */
export function isStandaloneDisplay(browser = currentWindow()) {
  if (!browser) return false;
  const iosStandalone = browser.navigator?.standalone === true;
  return iosStandalone || browser.matchMedia?.("(display-mode: standalone)")?.matches === true;
}

/** iOS Safari does not expose beforeinstallprompt; show its manual install path. */
export function isIosInstallBrowser(browser = currentWindow()) {
  if (!browser || isStandaloneDisplay(browser)) return false;
  const navigator = browser.navigator;
  if (!navigator) return false;
  return (
    /iPad|iPhone|iPod/u.test(navigator.userAgent) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1)
  );
}
