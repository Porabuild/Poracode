import { Checkbox } from "@heroui/react";
import { ArrowUpRight, Check, FolderX } from "lucide-react";
import { Trans, useLingui } from "@lingui/react/macro";
import type { ImportableSession } from "@/shared/contracts";
import { Button } from "@/renderer/components/common";
import { ProviderIcon } from "@/renderer/components/providers/ProviderIcon";
import { formatRelativeTime, formatShortDateTime } from "@/renderer/utils/formatTime";
import { compactFolderPath } from "./importFilters";

export function SessionImportRow(props: {
  session: ImportableSession;
  agentLabel: string;
  importedThreadId: string | undefined;
  isSelected: boolean;
  busy: boolean;
  onToggle: (id: string, selected: boolean) => void;
  onOpenThread: (threadId: string) => void;
}) {
  const { session, agentLabel, importedThreadId, isSelected, busy, onToggle, onOpenThread } = props;
  const { t } = useLingui();
  const alreadyImported = importedThreadId !== undefined;
  const heading = session.title ?? (session.preview || session.providerSessionId);
  const showPreview = Boolean(
    session.title && session.preview && session.preview !== session.title,
  );
  const fullTimestamp = formatShortDateTime(session.updatedAt);
  const relativeTime = fullTimestamp ? formatRelativeTime(session.updatedAt) : "";
  const folderDisplay = session.cwd ? compactFolderPath(session.cwd) : t`Unknown folder`;
  const missingFolder = Boolean(session.cwd && !session.cwdExists);

  const summaryBlock = (
    <span className="min-w-0 flex-1">
      <span className="block truncate text-sm font-medium text-foreground">{heading}</span>
      {showPreview ? (
        <span className="mt-0.5 block truncate text-xs text-muted">{session.preview}</span>
      ) : null}
      <span className="mt-1 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs text-muted">
        <span className="shrink-0">{agentLabel}</span>
        <span aria-hidden>·</span>
        <span
          className="min-w-0 truncate font-mono text-[11px]"
          {...(session.cwd ? { title: session.cwd } : {})}
        >
          {folderDisplay}
        </span>
        {missingFolder ? (
          <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-warning/10 px-1.5 py-0.5 text-[11px] font-medium text-warning">
            <FolderX className="size-3 shrink-0" aria-hidden />
            <span>
              <Trans>Folder missing</Trans>
            </span>
          </span>
        ) : null}
      </span>
    </span>
  );

  if (alreadyImported) {
    return (
      <li className="flex items-center gap-3 px-3.5 py-3">
        <div className="flex min-w-0 flex-1 items-center gap-3 opacity-65">
          <span className="flex size-4 shrink-0 items-center justify-center text-muted" aria-hidden>
            <Check className="size-3.5" />
          </span>
          <ProviderIcon
            kind={session.agentKind}
            tone="inactive"
            className="size-4 shrink-0 text-muted"
          />
          {summaryBlock}
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {relativeTime ? (
            <span
              className="hidden text-xs tabular-nums text-muted sm:inline"
              title={fullTimestamp}
            >
              {relativeTime}
            </span>
          ) : null}
          <span className="rounded-full bg-[var(--surface-hover)] px-2 py-0.5 text-[11px] font-medium text-muted">
            <Trans>Imported</Trans>
          </span>
          <Button
            size="sm"
            variant="ghost"
            className="h-7 min-w-0 px-2 text-xs"
            aria-label={t`Open ${heading}`}
            onPress={() => onOpenThread(importedThreadId)}
          >
            <Trans>Open</Trans>
            <ArrowUpRight className="size-3.5" aria-hidden />
          </Button>
        </div>
      </li>
    );
  }

  return (
    <li
      className={`flex items-center gap-3 px-3.5 py-3 transition-colors ${
        isSelected ? "bg-[var(--row-hover)]" : "hover:bg-[var(--row-hover)]"
      }`}
    >
      <Checkbox
        aria-label={heading}
        className="min-w-0 flex-1"
        isSelected={isSelected}
        isDisabled={busy}
        onChange={(next) => onToggle(session.id, next)}
      >
        <Checkbox.Content className="w-full min-w-0 items-center gap-3">
          <Checkbox.Control className="shrink-0 border border-[var(--hairline-strong)] bg-surface-secondary shadow-none">
            <Checkbox.Indicator />
          </Checkbox.Control>
          <ProviderIcon
            kind={session.agentKind}
            tone="inactive"
            className="size-4 shrink-0 text-muted"
          />
          {summaryBlock}
        </Checkbox.Content>
      </Checkbox>
      {relativeTime ? (
        <span className="shrink-0 text-xs tabular-nums text-muted" title={fullTimestamp}>
          {relativeTime}
        </span>
      ) : null}
    </li>
  );
}
