import { composerValues, saveComposerEntries } from "./composer-settings.js";

const key = "poracode-shared-settings";
const localFields = [
  "newsLineEnabled",
  "newsLineActivity",
  "dismissedPromotions",
  "audio",
  "themeMode",
  "themePreset",
  "customThemes",
  "codeWordWrap",
  "guiChatFontSize",
  "chatWidth",
  "uiDensity",
  "interfaceContrast",
  "uiFontFamily",
  "codeFontFamily",
  "colorfulProjectBadges",
  "sidebarTranslucency",
  "sidebarGlassTint",
  "locale",
  "usageDisplayMode",
  "usageDisplay",
  "gitReviewMode",
  "prCreateMode",
  "followUpBehavior",
  "threadRemoveAction",
  "openChatPullRequests",
  "confirmThreadDelete",
  "sidebarShortcutOrder",
  "sidebarHiddenShortcuts",
  "homeScopeEnabled",
  "newThreadMode",
  "notificationsEnabled",
  "notificationSound",
  "notificationFilter",
  "notificationStatuses",
  "notifyL2Cli",
  "autoShowTerminalPanel",
  "autoMarkDoneOnPrMerge",
  "terminalPosition",
  "collapseTerminalComposer",
  "cliPickerTarget",
  "scrollSpeed",
  "terminalFontFamily",
  "agentTerminalFontSize",
  "terminalPanelFontSize",
];
function values(doc) {
  return Object.fromEntries(
    localFields.filter((name) => Object.hasOwn(doc, name)).map((name) => [name, doc[name]]),
  );
}
function latest() {
  const data = JSON.parse(localStorage.getItem(key) ?? "{}");
  if (!data || typeof data !== "object" || Array.isArray(data))
    throw Error("Invalid device preferences");
  return data;
}

export function deviceSettings(port, redraw, appearance, loadLanguage) {
  function read(event) {
    if (event?.key && event.key !== key) return;
    let current = { notificationsEnabled: false };
    try {
      current = latest();
    } catch {
      /* use only memory */
    }
    port.preferences(JSON.stringify({ ...values(current), ...composerValues(current) }));
    if (event) {
      appearance();
      void loadLanguage(current.locale);
      redraw();
    }
    return current;
  }
  const opts = read();
  window.addEventListener("storage", read);
  return {
    initial: opts.locale,
    commit(change) {
      if (change.key === "composer-selection") {
        saveComposerEntries(change, latest, port);
        redraw();
        return;
      }
      let current = { notificationsEnabled: false },
        ok = false;
      try {
        const { key: field, patch, base } = change;
        if (
          !localFields.includes(field) ||
          !Object.hasOwn(patch, field) ||
          (change.hiddenBase === undefined
            ? Object.keys(patch).length !== 1
            : field !== "sidebarShortcutOrder" ||
              Object.keys(patch).length !== 2 ||
              !Array.isArray(patch.sidebarShortcutOrder) ||
              !Array.isArray(patch.sidebarHiddenShortcuts))
        )
          throw Error("Invalid local setting");
        current = latest();
        const pins = change.hiddenBase !== undefined;
        if (
          (JSON.stringify(current[field]) ?? "") === base &&
          (!pins || (JSON.stringify(current.sidebarHiddenShortcuts) ?? "") === change.hiddenBase)
        ) {
          const updated = {
            ...current,
            [field]: patch[field],
            ...(pins ? { sidebarHiddenShortcuts: patch.sidebarHiddenShortcuts } : {}),
          };
          localStorage.setItem(key, JSON.stringify(updated));
          current = latest();
          ok =
            JSON.stringify(current[field]) === JSON.stringify(patch[field]) &&
            (!pins ||
              JSON.stringify(current.sidebarHiddenShortcuts) ===
                JSON.stringify(patch.sidebarHiddenShortcuts));
        }
      } catch {
        /* Return failure without overwriting an unreadable document. */
      }
      port.deviceReply(change.revision, ok, JSON.stringify(values(current)));
      appearance();
      if (change.key === "locale") void loadLanguage(current.locale);
      redraw();
    },
    close() {
      window.removeEventListener("storage", read);
    },
  };
}
