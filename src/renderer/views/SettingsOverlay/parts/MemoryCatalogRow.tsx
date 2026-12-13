import { Fragment, useRef, useState, type MouseEvent, type ReactNode, type Ref } from "react";
import { Tooltip } from "@heroui/react";
import { Trans, useLingui } from "@lingui/react/macro";
import {
  Clock,
  Ellipsis,
  Folder,
  Globe,
  Pencil,
  Pin,
  PinOff,
  Trash2,
  type LucideIcon,
} from "lucide-react";
import { Button } from "@/renderer/components/common";
import { BottomSheet } from "@/renderer/components/common/BottomSheet";
import { ConfirmationPopover } from "@/renderer/components/common/ConfirmationPopover";
import { RelativeTime } from "@/renderer/components/common/RelativeTime";
import { SidebarButton } from "@/renderer/components/common/SidebarButton";
import { useLongPress } from "@/renderer/hooks/useLongPress";
import { formatShortDateTime } from "@/renderer/utils/formatTime";
import type { MemoryEntry } from "@/shared/memory";

function MemoryIconActionButton({
  ref,
  icon: Icon,
  label,
  danger = false,
  onPress,
}: {
  ref?: Ref<HTMLButtonElement> | undefined;
  icon: LucideIcon;
  label: string;
  danger?: boolean;
  onPress: () => void;
}) {
  return (
    <Tooltip delay={300}>
      <Button
        ref={ref}
        isIconOnly
        size="sm"
        variant="ghost"
        aria-label={label}
        className={`size-7 min-h-7 min-w-7 text-muted ${
          danger ? "hover:text-danger" : "hover:text-foreground"
        }`}
        onPress={onPress}
      >
        <Icon className="size-3.5" aria-hidden="true" />
      </Button>
      <Tooltip.Content placement="top" className="pointer-events-none">
        {label}
      </Tooltip.Content>
    </Tooltip>
  );
}

export function MemoryCatalogRow({
  entry,
  projectLabel,
  compact,
  editButtonRef,
  onPin,
  onEdit,
  onDelete,
}: {
  entry: MemoryEntry;
  projectLabel: string | undefined;
  compact: boolean;
  editButtonRef?: Ref<HTMLButtonElement> | undefined;
  onPin: () => void;
  onEdit: () => void;
  onDelete: () => void;
}) {
  const { t } = useLingui();
  const rowRef = useRef<HTMLLIElement>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [confirmMobileDelete, setConfirmMobileDelete] = useState(false);
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false);
  if (!compact && menuOpen) {
    setMenuOpen(false);
    setConfirmMobileDelete(false);
  }
  if (compact && deleteConfirmOpen) setDeleteConfirmOpen(false);

  const pinLabel = entry.pinned ? t`Unpin` : t`Pin to top`;
  const PinIcon = entry.pinned ? PinOff : Pin;
  const scopeLabel = entry.scope === "project" ? (projectLabel ?? t`Project`) : t`Global`;
  const formattedUpdatedAt = formatShortDateTime(entry.updatedAt);

  const metaParts: { key: string; content: ReactNode }[] = [];
  if (entry.category === "feedback") {
    metaParts.push({ key: "category", content: t`Feedback` });
  } else if (entry.category === "reference") {
    metaParts.push({ key: "category", content: t`Reference` });
  }
  if (entry.lockedByUser) {
    metaParts.push({ key: "locked", content: t`Edited by you` });
  }
  if (formattedUpdatedAt) {
    metaParts.push({
      key: "updated",
      content: (
        <span className="inline-flex items-center gap-1" title={t`Updated ${formattedUpdatedAt}`}>
          <Clock className="size-3 shrink-0" aria-hidden="true" />
          <RelativeTime iso={entry.updatedAt} />
        </span>
      ),
    });
  }

  function openMenu() {
    rowRef.current?.querySelector("button")?.focus();
    setConfirmMobileDelete(false);
    setMenuOpen(true);
  }

  function closeMenu() {
    setConfirmMobileDelete(false);
    setMenuOpen(false);
  }

  const longPress = useLongPress(compact ? openMenu : null);

  function selectAction(action: () => void) {
    closeMenu();
    action();
  }

  function handleCardClick(event: MouseEvent<HTMLLIElement>) {
    if (deleteConfirmOpen || menuOpen) return;
    const target = event.target;
    if (!(target instanceof Node) || !event.currentTarget.contains(target)) return;
    const interactive =
      target instanceof Element
        ? target.closest('button, a, input, textarea, [role="button"]')
        : null;
    if (interactive && event.currentTarget.contains(interactive)) return;
    const selection = window.getSelection();
    if (selection && selection.toString().trim().length > 0) return;
    onEdit();
  }

  return (
    // eslint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-noninteractive-element-interactions -- card shortcut to Edit; semantic Edit button provides keyboard access without nested buttons
    <li
      ref={rowRef}
      onClick={handleCardClick}
      className={`content-surface group flex w-full cursor-pointer items-start gap-3 px-3.5 py-3 text-left transition-colors hover:border-[var(--hairline)] hover:bg-[var(--row-hover)] ${
        entry.pinned ? "border-[var(--hairline)]" : ""
      }`}
      {...longPress}
    >
      <div className="min-w-0 flex-1">
        <p className="break-words text-sm leading-5 text-foreground">{entry.summary}</p>
        <div className="mt-1.5 flex flex-wrap items-center gap-x-1.5 gap-y-1 text-xs text-muted">
          {entry.pinned ? (
            <span className="inline-flex items-center gap-1 rounded-full bg-accent/15 px-1.5 py-0.5 text-[11px] font-medium leading-none text-accent">
              <Pin className="size-2.5 shrink-0" aria-hidden="true" />
              <Trans>Pinned</Trans>
            </span>
          ) : null}
          <span className="inline-flex min-w-0 max-w-full items-center gap-1">
            {entry.scope === "project" ? (
              <Folder className="size-3 shrink-0" aria-hidden="true" />
            ) : (
              <Globe className="size-3 shrink-0" aria-hidden="true" />
            )}
            <span className="truncate">{scopeLabel}</span>
          </span>
          {metaParts.map((part) => (
            <Fragment key={part.key}>
              <span aria-hidden="true">·</span>
              <span>{part.content}</span>
            </Fragment>
          ))}
        </div>
      </div>
      {compact ? (
        <Button
          ref={editButtonRef}
          size="sm"
          variant="ghost"
          isIconOnly
          aria-label={t`Memory actions`}
          aria-expanded={menuOpen}
          aria-haspopup="dialog"
          onPress={openMenu}
        >
          <Ellipsis className="size-3.5" aria-hidden="true" />
        </Button>
      ) : (
        <div
          className={`flex shrink-0 items-center gap-0.5 transition-opacity ${
            deleteConfirmOpen
              ? "opacity-100"
              : "opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 [@media(hover:none)]:opacity-100"
          }`}
        >
          <MemoryIconActionButton icon={PinIcon} label={pinLabel} onPress={onPin} />
          <MemoryIconActionButton
            ref={editButtonRef}
            icon={Pencil}
            label={t`Edit`}
            onPress={onEdit}
          />
          <ConfirmationPopover
            isOpen={deleteConfirmOpen}
            onOpenChange={setDeleteConfirmOpen}
            placement="bottom end"
            title={t`Delete memory?`}
            body={t`This memory will be permanently removed.`}
            actions={[
              {
                label: t`Delete`,
                variant: "danger",
                onPress: () => {
                  setDeleteConfirmOpen(false);
                  onDelete();
                },
              },
            ]}
            trigger={
              <Button
                isIconOnly
                size="sm"
                variant="ghost"
                aria-label={t`Delete`}
                className="size-7 min-h-7 min-w-7 text-muted hover:text-danger"
              >
                <Trash2 className="size-3.5" aria-hidden="true" />
              </Button>
            }
          />
        </div>
      )}
      {compact && menuOpen && (
        <BottomSheet label={t`Memory actions`} onClose={closeMenu}>
          <div className="m-sheet-head">
            <span className="min-w-0 truncate">{entry.summary}</span>
          </div>
          {confirmMobileDelete ? (
            <div className="space-y-3 px-2 pb-2 pt-1">
              <div className="space-y-1 px-1">
                <p className="text-sm font-medium text-foreground">
                  <Trans>Delete memory?</Trans>
                </p>
                <p className="text-xs text-muted">
                  <Trans>This memory will be permanently removed.</Trans>
                </p>
              </div>
              <div className="flex items-center justify-end gap-2">
                <Button
                  size="sm"
                  variant="ghost"
                  className="text-muted"
                  onPress={() => setConfirmMobileDelete(false)}
                >
                  <Trans>Cancel</Trans>
                </Button>
                <Button size="sm" variant="danger" onPress={() => selectAction(onDelete)}>
                  <Trans>Delete</Trans>
                </Button>
              </div>
            </div>
          ) : (
            <div className="m-sheet-list">
              <SidebarButton
                icon={<PinIcon className="size-4" />}
                label={pinLabel}
                onPress={() => selectAction(onPin)}
              />
              <SidebarButton
                icon={<Pencil className="size-4" />}
                label={t`Edit`}
                onPress={() => selectAction(onEdit)}
              />
              <SidebarButton
                icon={<Trash2 className="size-4 text-danger" />}
                label={<span className="text-danger">{t`Delete`}</span>}
                onPress={() => setConfirmMobileDelete(true)}
              />
            </div>
          )}
        </BottomSheet>
      )}
    </li>
  );
}
