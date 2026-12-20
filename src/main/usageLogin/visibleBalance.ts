import { createHash } from "node:crypto";
import type { BrowserPanelManager } from "../browser";
import { getUsageSecret, setUsageSecret } from "@/shared/usageSecretStore";
import { PROVIDER_CONFIGS } from "./providerLoginConfigs";

export function accountTag(account: string): string {
  return createHash("sha256").update(account).digest("hex");
}

// Observe completed, foreground billing navigations only. Never navigate, reload,
// or start a session. The next normal usage collection picks up the reading.
export function observeVisibleBalances(
  panel: BrowserPanelManager,
  cacheDir: string,
  enabled: (id: string) => boolean,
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
      const current = ++generation;
      const active = () =>
        current === generation &&
        panel.getActiveTab() === tab &&
        tab.isAttached() &&
        !tab.isDestroyed() &&
        tab.webContents.isFocused() &&
        tab.webContents.getURL() === event.tab.url;
      const update = async () => {
        if (!active() || !enabled(id)) return;
        const original = getUsageSecret(cacheDir, id, config.secretKey);
        if (!original) return;
        const saved = JSON.parse(original) as { accountTag?: string };
        if (!saved.accountTag) return;
        const reading = await config.read(tab.webContents);
        if (
          !reading ||
          accountTag(reading.account) !== saved.accountTag ||
          !active() ||
          !enabled(id) ||
          original !== getUsageSecret(cacheDir, id, config.secretKey)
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
      };
      clearTimeout(pending);
      pending = setTimeout(() => void update().catch(() => {}), 1500);
    }
  });
  return () => {
    generation++;
    clearTimeout(pending);
    unsubscribe();
  };
}
