import { randomBytes } from "node:crypto";
import { createServer } from "node:net";
import { once } from "node:events";
import { BACKEND_HOST_PROTOCOL_VERSION, isBackendHostRequest } from "@/shared/backendHostProtocol";
import { FramedIpcTransport } from "@/shared/ipc/transport/framedIpcTransport";
import { ipcProcedureMap } from "@/shared/ipc/procedureMap";
import { settingsMutationSchema, type SettingsSnapshot } from "@/shared/settingsTransactions";
import type { BackendHostClient } from "./BackendHostClient";

export type BloodOwner = Pick<BackendHostClient, "call" | "callDatabase" | "callService">;

// The delegated worker borrows only these settings. Consent is exclusively
// projected and mutated by privacy-v1. No owner lifecycle operation is forwarded.
const fields = new Set([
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
  "gitTextLanguage",
  "locale",
  "usageDisplayMode",
  "usageDisplay",
  "gitReviewMode",
  "prCreateMode",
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
  "followUpBehavior",
  "threadRemoveAction",
  "openChatPullRequests",
  "threadDocksOrder",
  "threadToolRailOffset",
  "confirmThreadDelete",
  "skipRevertConfirm",
  "workspaces",
  "launchAtStartup",
  "startMinimized",
  "closeToTray",
  "preventSleepWhen",
  "preventScreenLockWhen",
  "editorLspEnabled",
  "crossagentRoutingGuide",
]);
const entries = new Set([
  "providerConfigs",
  "providerModelPreferences",
  "lastPresentationModeByAgent",
  "disabledBuiltInMcpTools",
  "browser",
]);
const readOnly = new Set([
  "remoteAccessLanAllowed",
  "agentSelectionUsage",
  "crossagentSelectionUsage",
  "crossagentRoutingOverrides",
]);

function borrowedEntry(field: string, key: unknown): boolean {
  return entries.has(field) && (field !== "browser" || key === "allowDataAccess");
}

/** Revision keys name their subject, so they are filtered like the values. */
function borrowedRevision(subjectId: string): boolean {
  const [kind, field, key] = JSON.parse(subjectId) as string[];
  if (field === undefined) return false;
  if (kind === "field") return fields.has(field);
  return kind === "entry" && borrowedEntry(field, key);
}

function borrowedSnapshot({ authorityId, revisions, settings }: SettingsSnapshot) {
  const borrowed: Record<string, unknown> = Object.fromEntries(
    Object.entries(settings).filter(
      ([key]) => fields.has(key) || entries.has(key) || readOnly.has(key),
    ),
  );
  if (settings.browser) borrowed.browser = { allowDataAccess: settings.browser.allowDataAccess };
  return {
    authorityId,
    revisions: Object.fromEntries(
      Object.entries(revisions).filter(([subjectId]) => borrowedRevision(subjectId)),
    ),
    settings: borrowed,
  };
}

export async function forwardBloodControl(owner: BloodOwner, input: unknown): Promise<unknown> {
  if (!isBackendHostRequest(input)) throw new Error("Invalid control request");
  if (input.operation === "call-supervisor") {
    const { type, payload } = input.payload;
    if (type === "listWslDistros" || type === "getCrossagentRouting") return owner.call(type, {});
    if (type === "resolveWslProjectParent")
      return owner.call(type, ipcProcedureMap[type].payloadSchema.parse(payload));
  }
  if (input.operation === "call-database") {
    const { name, payload } = input.payload;
    if (name === "dbGetProjects") return owner.callDatabase(name, {});
    if (name === "memoryCommand")
      return owner.callDatabase(name, ipcProcedureMap[name].payloadSchema.parse(payload));
  }
  if (input.operation === "call-service") {
    const { name, payload } = input.payload;
    switch (name) {
      case "settingsTransactionSnapshot":
        return borrowedSnapshot(await owner.callService(name, {}));
      case "settingsTransactionMutate": {
        const mutation = settingsMutationSchema.parse(payload);
        if (
          !mutation.edits.every(({ subject }) =>
            subject.kind === "field"
              ? fields.has(subject.field)
              : subject.kind === "entry" && borrowedEntry(subject.field, subject.key),
          )
        )
          break;
        const { status } = await owner.callService(name, mutation);
        return { status };
      }
      case "getRemoteAccessPairing":
      case "sshDiscoverHosts":
        return owner.callService(name, {});
      case "sshConnect":
      case "sshDisconnect":
      case "setRemoteAccessEnabled":
      case "setRemoteAccessLanEnabled":
      case "removeCrossagentRoutingOverride":
      case "removeCrossagentMemoryEntry":
      case "updateCrossagentMemoryEntryTags":
        return owner.callService(name, ipcProcedureMap[name].payloadSchema.parse(payload));
    }
  }
  throw new Error("Unsupported desktop operation");
}

// The one-use capability travels only on private bootstrap stdin. Reuse
// host framing for large snapshots without relaxing the 16 KiB line limit.
export async function openBloodControl(owner: BloodOwner, assertActive: () => void) {
  const token = randomBytes(32).toString("hex");
  const peers = new Set<FramedIpcTransport>();
  let selected: FramedIpcTransport | undefined;
  const server = createServer((socket) => {
    if (selected || peers.size >= 4) {
      socket.destroy();
      return;
    }
    const peer = new FramedIpcTransport(socket, {
      role: "supervisor",
      expectedToken: token,
      // A hello is about 150 bytes. Nothing larger is buffered before the token check.
      maxHandshakeFrameBytes: 1024,
    });
    peers.add(peer);
    // Wall clock, not idle time: a peer that trickles bytes cannot keep its slot.
    const handshake = setTimeout(() => peer.close(), 5000);
    handshake.unref();
    peer.onClose(() => {
      clearTimeout(handshake);
      peers.delete(peer);
    });
    peer.once("ready", () => {
      clearTimeout(handshake);
      if (selected) {
        peer.close();
        return;
      }
      selected = peer;
      server.close();
      for (const other of peers) if (other !== peer) other.close();
    });
    let pending = 0;
    // Calls run side by side, so a slow one never holds up the rest.
    peer.onMessage((input) => {
      if (peer !== selected || pending >= 8 || !isBackendHostRequest(input)) {
        peer.close();
        return;
      }
      pending += 1;
      const reply = { version: BACKEND_HOST_PROTOCOL_VERSION, kind: "reply", replyTo: input.id };
      void Promise.resolve()
        .then(() => {
          assertActive();
          return forwardBloodControl(owner, input);
        })
        .then(
          (data) => ({ ...reply, ok: true, data }),
          () => ({ ...reply, ok: false, error: "Desktop operation failed" }),
        )
        .then((message) => {
          pending -= 1;
          if (peer.isConnected)
            peer.send(message, (error) => {
              if (error) peer.close();
            });
        })
        .catch(() => peer.close());
    });
  });
  const close = () => {
    if (server.listening) server.close();
    for (const peer of peers) peer.close();
  };
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") {
    close();
    throw new Error("Desktop control unavailable");
  }
  const timer = setTimeout(() => {
    if (!selected) close();
  }, 15000);
  timer.unref();
  server.on("close", () => clearTimeout(timer));
  server.on("error", close);
  return { grant: { version: 1, port: address.port, token }, close };
}
