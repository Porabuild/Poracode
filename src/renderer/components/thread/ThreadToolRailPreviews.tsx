import { FileDiff, FolderOpen, Smartphone, TerminalSquare } from "lucide-react";
import { useLingui } from "@lingui/react/macro";
import { usePanelStore } from "@/renderer/state/panelStore";
import { ThreadInfoPreview } from "./ThreadInfoButton";
import { FilesToolPreview } from "./ThreadToolFilesPreview";
import { GitToolPreview } from "./ThreadToolGitPreview";
import { NotesToolPreview } from "./ThreadToolNotesPreview";
import { ThreadToolPreviewCard } from "./ThreadToolPreviewCard";
import { TerminalToolPreview } from "./ThreadToolTerminalPreview";

/**
 * The device inventory is not read here: the host's discovery shells out to
 * the platform tools (`adb devices` starts the adb server when it is not
 * running) and takes seconds, which a hover must not trigger.
 */
export function DevicesToolPreview({ threadId }: { threadId: string }) {
  const { t } = useLingui();
  const openForThread = usePanelStore((s) => s.deviceWorkspaceThreadId === threadId);
  return (
    <ThreadToolPreviewCard
      icon={Smartphone}
      title={t`Devices`}
      empty={openForThread ? t`Open for this thread` : t`Simulators, emulators, and devices`}
    />
  );
}

/** Card body for one side-rail tool; mounted only while its card is open. */
export function ThreadToolPreview(props: {
  toolId: string;
  threadId: string;
  projectId: string;
  worktreePath?: string | undefined;
  worktreePending?: boolean | undefined;
}) {
  const { toolId, threadId, projectId, worktreePath, worktreePending = false } = props;
  const { t } = useLingui();
  if (worktreePending && (toolId === "git" || toolId === "files" || toolId === "terminal")) {
    const pendingMeta = {
      git: { icon: FileDiff, title: t`Git` },
      files: { icon: FolderOpen, title: t`Files` },
      terminal: { icon: TerminalSquare, title: t`Terminal` },
    }[toolId];
    return (
      <ThreadToolPreviewCard
        icon={pendingMeta.icon}
        title={pendingMeta.title}
        empty={t`Creating worktree…`}
      />
    );
  }
  switch (toolId) {
    case "git":
      return (
        <GitToolPreview threadId={threadId} projectId={projectId} worktreePath={worktreePath} />
      );
    case "files":
      return <FilesToolPreview projectId={projectId} worktreePath={worktreePath} />;
    case "terminal":
      return <TerminalToolPreview projectId={projectId} worktreePath={worktreePath} />;
    case "notes":
      return <NotesToolPreview projectId={projectId} />;
    case "devices":
      return <DevicesToolPreview threadId={threadId} />;
    case "thread-info":
      return <ThreadInfoPreview threadId={threadId} interactive />;
    default:
      return null;
  }
}
