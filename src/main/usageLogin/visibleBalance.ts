import { createHash } from "node:crypto";
import type { BrowserPanelManager } from "../browser";
import { getUsageSecret, setUsageSecret } from "@/shared/usageSecretStore";
import { PROVIDER_CONFIGS, USAGE_PROVIDER_BY_ID } from "./providerLoginConfigs";

export function accountTag(account: string): string {
  return createHash("sha256").update(account).digest("hex");
}

// Only arm a background read after a focused, linked page has been verified.
// Never navigate, reload or focus a tab. An unchanged DOM is not a new reading.
export function observeVisibleBalances(
  panel: BrowserPanelManager,
  cacheDir: string,
  intervalMinutes: (id: string, defaultMinutes: number) => number,
  publish: (id: string) => Promise<unknown>,
): () => void {
  const targets = Object.entries(PROVIDER_CONFIGS).filter(
    ([, config]) => config.kind === "balance",
  );
  let pending: ReturnType<typeof setTimeout> | undefined;
  let generation = 0;
  const unsubscribe = panel.addEventListener((event) => {
    if (event.type !== "tab-updated" || event.tab.loading) return;
    for (const [id, config] of targets) {
      if (config.kind !== "balance" || !config.matches(event.tab.url)) continue;
      const tab = panel.getActiveTab();
      if (!tab || tab.tabId !== event.tab.tabId) continue;
      if (!tab.isAttached() || tab.isDestroyed() || !tab.webContents.isFocused()) continue;
      const current = ++generation;
      const defaultMinutes =
        USAGE_PROVIDER_BY_ID.get(id)?.refreshPolicy?.defaultIntervalMinutes ?? 30;
      const attached = () =>
        current === generation &&
        panel.getTab(tab.tabId) === tab &&
        tab.isAttached() &&
        !tab.isDestroyed() &&
        tab.webContents.getURL() === event.tab.url;
      const update = async (background: boolean) => {
        if (
          !attached() ||
          (!background && !tab.webContents.isFocused()) ||
          !intervalMinutes(id, defaultMinutes)
        )
          return;
        const original = getUsageSecret(cacheDir, id, config.secretKey);
        if (!original) return;
        const saved = JSON.parse(original) as {
          accountTag?: string;
          cents?: number;
          gcpCents?: number;
        };
        if (!saved.accountTag) return;
        const reading = await config.read(tab.webContents);
        const minutes = intervalMinutes(id, defaultMinutes);
        if (
          !reading ||
          accountTag(reading.account) !== saved.accountTag ||
          !attached() ||
          !minutes ||
          original !== getUsageSecret(cacheDir, id, config.secretKey)
        )
          return;
        pending = setTimeout(() => void update(true).catch(() => {}), minutes * 60_000);
        if (background && reading.cents === saved.cents && reading.gcpCents === saved.gcpCents)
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
      clearTimeout(pending);
      pending = setTimeout(() => void update(false).catch(() => {}), 1500);
    }
  });
  return () => {
    generation++;
    clearTimeout(pending);
    unsubscribe();
  };
}
