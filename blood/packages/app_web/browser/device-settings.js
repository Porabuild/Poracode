import { composerValues, saveComposerEntries } from "./composer-settings.js";

const key = "poracode-shared-settings";
// The renderer keeps this answer in its own item, so both clients must too.
const revertKey = "poracode-chat-checkpoint-revert-skip-confirm";
const revertField = "skipRevertConfirm";
const localFields = [
  "favoriteModels",
  "commitDefaultAction",
  "newsLineEnabled",
  "newsLineActivity",
  "dismissedPromotions",
  "lastUsedProjectDirs",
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
  "gitTextLanguage",
  "usageDisplayMode",
  "usageDisplay",
  "gitReviewMode",
  "prCreateMode",
  "followUpBehavior",
  "threadRemoveAction",
  "openChatPullRequests",
  "threadDocksOrder",
  "threadToolRailOffset",
  "confirmThreadDelete",
  "sidebarShortcutOrder",
  "sidebarHiddenShortcuts",
  "homeScopeEnabled",
  "newThreadMode",
  "notificationsEnabled",
  "notificationSound",
  "workspaces",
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

function revertAnswer() {
  return localStorage.getItem(revertKey) === "1" ? { [revertField]: true } : {};
}
function saveRevertAnswer(change) {
  if (Object.keys(change.patch).length !== 1 || change.patch[revertField] !== true)
    throw Error("Invalid local setting");
  localStorage.setItem(revertKey, "1");
  return localStorage.getItem(revertKey) === "1";
}

export function deviceSettings(port, redraw, appearance, loadLanguage) {
  function read(event) {
    if (event?.key && event.key !== key && event.key !== revertKey) return;
    let current;
    try {
      current = latest();
    } catch {
      // A broken storage event is not a request to reset the active document.
      if (event) return;
      current = { notificationsEnabled: false };
    }
    port.preferences(
      JSON.stringify({ ...values(current), ...revertAnswer(), ...composerValues(current) }),
    );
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
      let current;
      let ok = false;
      try {
        if (change.key === revertField) {
          current = latest();
          ok = saveRevertAnswer(change);
          port.deviceReply(
            change.revision,
            ok,
            JSON.stringify({ ...values(current), ...revertAnswer() }),
          );
          redraw();
          return;
        }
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
      // An absent document tells Blood to retain the last committed projection.
      // A compare-and-swap conflict instead returns the actual winning values.
      port.deviceReply(
        change.revision,
        ok,
        current ? JSON.stringify({ ...values(current), ...revertAnswer() }) : "",
      );
      if (current) {
        appearance();
        if (change.key === "locale") void loadLanguage(current.locale);
      }
      redraw();
    },
    close() {
      window.removeEventListener("storage", read);
    },
  };
}
