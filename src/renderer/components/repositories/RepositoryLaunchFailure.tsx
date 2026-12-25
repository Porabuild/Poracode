import { Trans } from "@lingui/react/macro";
import { Button } from "@/renderer/components/common/Button";
import { ThreadDockSection } from "@/renderer/components/thread/ThreadDockUI";

/** Why the last launch could not make its worktree, above the prompt it kept. */
export function RepositoryLaunchFailure(props: {
  message: string;
  canRetry: boolean;
  onChange: () => void;
  onRetry: () => void;
}) {
  return (
    <ThreadDockSection className="border-b-0!">
      <div role="alert" className="flex flex-wrap items-center gap-x-3 gap-y-2 px-3 py-2 text-xs">
        <span className="min-w-0 flex-1 basis-52 break-words text-danger">{props.message}</span>
        <span className="ml-auto flex shrink-0 items-center gap-1">
          <Button size="sm" variant="ghost" onPress={props.onChange}>
            <Trans>Change repos</Trans>
          </Button>
          <Button size="sm" variant="tertiary" isDisabled={!props.canRetry} onPress={props.onRetry}>
            <Trans>Try again</Trans>
          </Button>
        </span>
      </div>
    </ThreadDockSection>
  );
}
