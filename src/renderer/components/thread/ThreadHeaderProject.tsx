import { Button, Tooltip } from "@heroui/react";
import { Folder } from "lucide-react";
import { useLingui } from "@lingui/react/macro";
import { openNewThread } from "@/renderer/actions/threadActions";
import { openInMainWindowFromThread } from "@/renderer/actions/threadWindowActions";
import { switchWorkspaceForProject } from "@/renderer/actions/workspaceActions";
import { TuxIcon } from "@/renderer/components/common/TuxIcon";

/**
 * The pane header's project breadcrumb. Clicking it starts a draft in this
 * exact project, following the project's workspace first. A detached thread
 * window forwards the request to the main window, which owns that workspace
 * selection and the actual draft navigation.
 */
export function ThreadHeaderProject(props: {
  projectId: string;
  projectName?: string;
  isWsl?: boolean;
}) {
  const { t } = useLingui();
  if (!props.projectName && !props.isWsl) return null;
  const projectLabel = props.projectName ? t`New thread in ${props.projectName}` : null;

  return (
    <div className="flex min-w-0 shrink-0 items-center">
      {props.projectName && projectLabel ? (
        <Tooltip delay={150}>
          <Button
            aria-label={projectLabel}
            size="sm"
            variant="ghost"
            className="poracode-overlay-header__controls poracode-thread-pane-project h-6 min-h-6 max-w-[140px] min-w-0 shrink justify-start gap-1 rounded px-1.5 text-xs font-normal leading-tight text-muted/60 hover:bg-[var(--row-hover)] hover:text-foreground @max-[560px]:max-w-28 @max-[400px]:w-6 @max-[400px]:max-w-6 @max-[400px]:justify-center @max-[400px]:gap-0 @max-[400px]:px-0"
            onPress={() => {
              if (openInMainWindowFromThread({ kind: "project-draft" })) return;
              switchWorkspaceForProject(props.projectId);
              openNewThread(props.projectId);
            }}
          >
            <Folder className="size-3.5 shrink-0" />
            <span className="min-w-0 truncate @max-[400px]:hidden">{props.projectName}</span>
          </Button>
          <Tooltip.Content placement="bottom">{projectLabel}</Tooltip.Content>
        </Tooltip>
      ) : null}
      {props.isWsl ? <TuxIcon className="h-3 w-auto shrink-0 px-1 text-muted/60" /> : null}
    </div>
  );
}
