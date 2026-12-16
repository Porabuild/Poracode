import { useEffect, useRef, useState, type ReactNode } from "react";
import { useLingui } from "@lingui/react/macro";
import {
  ClipboardPaste,
  ClipboardType,
  Copy,
  Eraser,
  ExternalLink,
  GitPullRequest,
  Globe,
  Link2,
  MessageSquarePlus,
  MessagesSquare,
  Mic,
  Redo2,
  Scissors,
  Smile,
  Square,
  TextSelect,
  Trash2,
  Undo2,
  type LucideIcon,
} from "lucide-react";
import type { KeybindingEntry } from "@/shared/keybindings";
import {
  formatCommandShortcut,
  formatKeybinding,
  type PlatformName,
} from "@/renderer/commands/keybindingMatcher";
import { useKeybindingStore } from "@/renderer/commands/keybindingStore";
import {
  ContextMenuSurface,
  dismissOpenContextMenus,
  type ContextMenuEntry,
  type ContextMenuItem,
} from "@/renderer/components/common/ContextMenu";
import {
  resolveEditContextMenu,
  resolveEditPlatform,
  runEditContextAction,
  type EditActionId,
  type EditContextRequest,
  type EditMenuAction,
  type EditMenuModelEntry,
} from "@/renderer/components/common/editContextMenu";

interface OpenEditMenuState {
  request: EditContextRequest;
  keybindings: readonly KeybindingEntry[];
}

const ACTION_ICONS: Record<EditActionId, LucideIcon> = {
  emoji: Smile,
  "voice-input": Mic,
  undo: Undo2,
  redo: Redo2,
  cut: Scissors,
  copy: Copy,
  paste: ClipboardPaste,
  "paste-plain": ClipboardType,
  delete: Trash2,
  "select-all": TextSelect,
  clear: Eraser,
  "review-pr": GitPullRequest,
  "open-in-app-browser": Globe,
  "open-in-system-browser": ExternalLink,
  "copy-link": Link2,
  "add-to-chat": MessageSquarePlus,
  "add-to-side-chat": MessagesSquare,
};

/**
 * Right-click menu for text fields, selections, and links.
 *
 * The popup is the shared {@link ContextMenuSurface}: same rows, shortcuts,
 * and dismissal as the rest of the app. This host only decides when that menu
 * should open and which of its actions apply. Surfaces that already call
 * preventDefault (threads, files, the terminal) keep their own menu.
 */
export function EditContextMenuHost() {
  const { t } = useLingui();
  const requestRef = useRef<EditContextRequest | null>(null);
  const [menuState, setMenuState] = useState<OpenEditMenuState | null>(null);

  useEffect(() => {
    const onContextMenu = (event: MouseEvent) => {
      if (isCoarsePointerOnly()) return;
      const target = event.target;
      const element =
        target instanceof Element ? target : target instanceof Node ? target.parentElement : null;
      if (element?.closest("[role='menu'], [role='menuitem']")) {
        event.preventDefault();
        return;
      }
      if (event.defaultPrevented) return;
      const next = resolveEditContextMenu(event);
      if (!next) return;
      event.preventDefault();
      dismissOpenContextMenus();
      requestRef.current = next;
      setMenuState({
        request: next,
        keybindings: useKeybindingStore.getState().keybindings,
      });
    };
    document.addEventListener("contextmenu", onContextMenu);
    return () => document.removeEventListener("contextmenu", onContextMenu);
  }, []);

  const labels: Record<EditActionId, string> = {
    emoji: t`Emoji`,
    "voice-input": t`Start voice input`,
    undo: t`Undo`,
    redo: t`Redo`,
    cut: t`Cut`,
    copy: t`Copy`,
    paste: t`Paste`,
    "paste-plain": t`Paste as plain text`,
    delete: t`Delete`,
    "select-all": t`Select all`,
    clear: t`Clear`,
    "review-pr": t`Review PR`,
    "open-in-app-browser": t`Open in Poracode browser`,
    "open-in-system-browser": t`Open in system browser`,
    "copy-link": t`Copy link`,
    "add-to-chat": t`Add to chat`,
    "add-to-side-chat": t`Add to side chat`,
  };
  const stopVoiceLabel = t`Stop voice input`;
  const items = menuState
    ? toContextMenuEntries(
        menuState.request.entries,
        labels,
        stopVoiceLabel,
        resolveEditPlatform(),
        menuState.keybindings,
      )
    : [];
  const position = menuState ? { x: menuState.request.x, y: menuState.request.y } : null;

  return (
    <ContextMenuSurface
      position={position}
      items={items}
      onAction={(key) => {
        const current = requestRef.current;
        if (current) runEditContextAction(key, current);
      }}
      onClose={() => setMenuState(null)}
    />
  );
}

function iconForAction(entry: EditMenuAction): ReactNode {
  if (entry.id === "voice-input" && entry.active) {
    return <Square className="size-3 fill-current" aria-hidden />;
  }
  const Icon = ACTION_ICONS[entry.id];
  return <Icon className="size-3.5" aria-hidden />;
}

function formatEditShortcut(
  id: EditActionId,
  platform: PlatformName,
  keybindings: readonly KeybindingEntry[],
): string | undefined {
  switch (id) {
    case "emoji":
      if (platform === "darwin") return "⌃⌘Space";
      if (platform === "win32") return "Win+.";
      return undefined;
    case "voice-input":
      return formatCommandShortcut("composer.start-dictation", keybindings, platform) || undefined;
    case "undo":
      return formatKeybinding("Mod+Z", platform) || undefined;
    case "redo":
      return (
        formatKeybinding(platform === "win32" ? "Ctrl+Y" : "Mod+Shift+Z", platform) || undefined
      );
    case "cut":
      return formatKeybinding("Mod+X", platform) || undefined;
    case "copy":
      return formatKeybinding("Mod+C", platform) || undefined;
    case "paste":
      return formatKeybinding("Mod+V", platform) || undefined;
    case "paste-plain":
      return formatKeybinding("Mod+Shift+V", platform) || undefined;
    case "select-all":
      return formatKeybinding("Mod+A", platform) || undefined;
    default:
      return undefined;
  }
}

function toContextMenuEntries(
  entries: readonly EditMenuModelEntry[],
  labels: Record<EditActionId, string>,
  stopVoiceLabel: string,
  platform: PlatformName,
  keybindings: readonly KeybindingEntry[],
): ContextMenuEntry[] {
  return entries.map((entry) => {
    if (entry.type === "separator") return { type: "separator" };
    const shortcut = formatEditShortcut(entry.id, platform, keybindings);
    const label = entry.id === "voice-input" && entry.active ? stopVoiceLabel : labels[entry.id];
    const item: ContextMenuItem = {
      id: entry.id,
      label,
      icon: iconForAction(entry),
      isDisabled: !entry.enabled,
      ...(shortcut ? { shortcut } : {}),
    };
    return item;
  });
}

function isCoarsePointerOnly(): boolean {
  if (typeof window.matchMedia !== "function") return false;
  return (
    window.matchMedia("(pointer: coarse)").matches && !window.matchMedia("(pointer: fine)").matches
  );
}
