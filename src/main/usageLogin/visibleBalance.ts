import { reloadBalance } from "./reloadBalance";
import { createHash } from "node:crypto";
import type { BrowserPanelManager } from "../browser";
import { getUsageSecret, setUsageSecret } from "@/shared/usageSecretStore";
import { PROVIDER_CONFIGS, USAGE_PROVIDER_BY_ID } from "./providerLoginConfigs";

const SESSION_RELOAD_MINUTES = 30;

export function accountTag(account: string): string {
  return createHash("sha256").update(account).digest("hex");
}

// Only the confirmed, explicitly opted-in login tab may reload. Ordinary tabs stay passive.
export function observeVisibleBalances(
  panel: BrowserPanelManager,
  cacheDir: string,
  intervalMinutes: (id: string, defaultMinutes: number) => number,
  publish: (id: string) => Promise<unknown>,
): () => void {
  const targets = Object.entries(PROVIDER_CONFIGS).filter(
    ([, config]) => config.kind === "balance",
  );
  let current:
    | { id: string; tabId: string; url: string; owned: boolean; stop: (close: boolean) => void }
    | undefined;

  function watch(id: string, tabId: string, owned: boolean): boolean {
    const config = PROVIDER_CONFIGS[id];
    const tab = panel.getTab(tabId);
    if (config?.kind !== "balance" || !tab || tab.isDestroyed() || !tab.isAttached()) return false;
    const url = tab.webContents.getURL();
    const minutes = () =>
      intervalMinutes(
        id,
        USAGE_PROVIDER_BY_ID.get(id)?.refreshPolicy?.defaultIntervalMinutes ?? 30,
      );
    const initial = minutes();
    const controller = new AbortController();
    if (!config.matches(url) || !initial) return false;
    current?.stop(current.tabId !== tabId);
    const sessionId = "usage:" + tabId;
    const expires = Date.now() + 86_400_000;
    let pending: ReturnType<typeof setTimeout>;
    const stop = (close: boolean) => {
      if (current?.stop !== stop) return;
      current = undefined;
      controller.abort();
      clearTimeout(pending);
      if (owned) {
        if (close && panel.getTab(tabId) === tab) void panel.closeTab(tabId).catch(() => {});
        panel.setAutomationSession(sessionId, false);
      }
    };
    const attached = () =>
      current?.stop === stop &&
      panel.getTab(tabId) === tab &&
      tab.isAttached() &&
      !tab.isDestroyed() &&
      tab.webContents.getURL() === url;
    const check = async (background: boolean) => {
      if (!attached() || (!background && !tab.webContents.isFocused())) return stop(false);
      if (Date.now() >= expires || !minutes()) return stop(true);
      const original = getUsageSecret(cacheDir, id, config.secretKey);
      if (!original) return stop(true);
      const saved = JSON.parse(original) as {
        accountTag?: string;
        cents?: number;
        gcpCents?: number;
      };
      if (!saved.accountTag) return stop(true);
      if (owned && tab.webContents.isFocused()) {
        // On macOS the guest can report the window's focus even with its drawer hidden.
        const focused: unknown =
          await tab.webContents.mainFrame.executeJavaScript("document.hasFocus()");
        if (!attached()) return stop(false);
        if (focused !== false) {
          pending = setTimeout(tick, SESSION_RELOAD_MINUTES * 60_000);
          return;
        }
      }
      const reading = owned
        ? await reloadBalance(tab.webContents, controller.signal, config.read)
        : await config.read(tab.webContents);
      const interval = minutes();
      if (!attached()) return stop(false);
      if (
        !reading ||
        accountTag(reading.account) !== saved.accountTag ||
        !interval ||
        original !== getUsageSecret(cacheDir, id, config.secretKey)
      )
        return stop(true);
      pending = setTimeout(
        tick,
        Math.min(
          (owned ? SESSION_RELOAD_MINUTES : interval) * 60_000,
          Math.max(0, expires - Date.now()),
        ),
      );
      // An unchanged DOM is not evidence of a fresh server reading.
      if (
        !owned &&
        background &&
        reading.cents === saved.cents &&
        reading.gcpCents === saved.gcpCents
      )
        return;
      setUsageSecret(
        cacheDir,
        id,
        config.secretKey,
        JSON.stringify({
          accountTag: saved.accountTag,
          cents: reading.cents,
          gcpCents: reading.gcpCents,
          capturedAt: Date.now(),
        }),
      );
      await publish(id);
    };
    const tick = () => void check(true).catch(() => stop(true));
    current = { id, tabId, url, owned, stop };
    if (owned) {
      panel.setAutomationSession(sessionId, true);
      pending = setTimeout(tick, SESSION_RELOAD_MINUTES * 60_000);
    } else {
      pending = setTimeout(() => void check(false).catch(() => stop(false)), 1500);
    }
    return true;
  }

  panel.linkedLoginObserver = {
    retain: (id, tabId) => watch(id, tabId, true),
    release: (id) => {
      if (current?.id === id) current.stop(true);
    },
  };
  const unsubscribe = panel.addEventListener((event) => {
    if (event.type === "state" && current && !panel.getTab(current.tabId)) current.stop(false);
    if (event.type !== "tab-updated") return;
    if (current?.tabId === event.tab.tabId && event.tab.url !== current.url) current.stop(false);
    if (event.tab.loading || current?.owned) return;
    for (const [id, config] of targets) {
      if (config.kind !== "balance" || !config.matches(event.tab.url)) continue;
      const tab = panel.getActiveTab();
      if (
        tab?.tabId === event.tab.tabId &&
        tab.isAttached() &&
        !tab.isDestroyed() &&
        tab.webContents.isFocused()
      )
        watch(id, tab.tabId, false);
    }
  });
  return () => {
    unsubscribe();
    delete panel.linkedLoginObserver;
    current?.stop(true);
  };
}
