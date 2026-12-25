import type { ReactNode } from "react";
import { Archive, ArrowUp, GitPullRequest, Lock, Sparkles } from "lucide-react";
import { Button, Tooltip } from "@heroui/react";
import { Trans, useLingui } from "@lingui/react/macro";
import type { CommitDefaultAction } from "@/shared/contracts";
import { useCompactLayout } from "@/renderer/adaptiveLayout";
import { isAppleClient } from "@/renderer/utils/appleClient";
import type { GitActionPhase } from "@/renderer/state/gitReviewActionStore";
import { PixelLoader, TextArea } from "@/renderer/components/common";
import { GitReviewSection } from "./GitReviewSection";
import { ActionPhaseLabel } from "./ActionPhaseLabel";
import type { PanelAction } from "./PanelActionPopover";
import { withRepositoryName } from "./repositoryActionLabel";
import { SplitActionButton } from "./SplitActionButton";
import {
  COMMIT_ACTION_LABELS,
  getAvailableCommitActions,
  resolvePrimaryCommitAction,
} from "./commitActions";

// Static icon per commit action — the visual twin of COMMIT_ACTION_LABELS.
const COMMIT_ACTION_ICONS: Record<CommitDefaultAction, ReactNode> = {
  commit: <Lock className="size-3.5" />,
  "commit-push": <ArrowUp className="size-3.5" />,
  "commit-push-pr": <GitPullRequest className="size-3.5" />,
};

/** Commit message and the commit split button, shown while the tree has changes. */
export function CommitPanel(props: {
  hasPendingPullStash: boolean;
  hasStagedChanges: boolean;
  hasRemote: boolean;
  commitMessage: string;
  setCommitMessage: (msg: string) => void;
  canCommitStaged: boolean;
  canGenerateMessage: boolean;
  canCreatePr: boolean;
  commitDefaultAction: CommitDefaultAction;
  setCommitDefaultAction: (action: CommitDefaultAction) => void;
  isCommitting: boolean;
  isGenerating: boolean;
  prLoading: boolean;
  actionPhase: GitActionPhase | null;
  /** Any Git or pull request action is running against this checkout. */
  isBusy: boolean;
  /** Names the repository on the button when the project has several. */
  repositoryName?: string | undefined;
  /** Steps that do not need the changes committed, listed after the commit variants. */
  otherSteps: readonly PanelAction[];
  handleCommit: (addAll: boolean, pushAfter?: boolean) => Promise<boolean>;
  handleCommitAndCreatePr: (addAll: boolean) => Promise<void>;
  handleGenerateMessage: () => Promise<void>;
}) {
  const {
    hasPendingPullStash,
    hasStagedChanges,
    hasRemote,
    commitMessage,
    setCommitMessage,
    canCommitStaged,
    canGenerateMessage,
    canCreatePr,
    commitDefaultAction,
    setCommitDefaultAction,
    isCommitting,
    isGenerating,
    prLoading,
    actionPhase,
    isBusy,
    repositoryName,
    otherSteps,
    handleCommit,
    handleCommitAndCreatePr,
    handleGenerateMessage,
  } = props;
  const { t } = useLingui();
  const compactLayout = useCompactLayout();

  // Resolve which commit action the primary button performs. The user's
  // sticky last-used choice wins when it's actually available; otherwise we
  // degrade to the strongest available action (push needs a remote, PR needs
  // a target branch) without overwriting their stored preference.
  const addAll = !hasStagedChanges;
  // `canCommitStaged` covers the repo-state preconditions; `isBusy` adds
  // "nothing else is running", so every commit entry point shares one flag.
  const canRunCommitAction = canCommitStaged && !isBusy;
  const availableCommitActions = getAvailableCommitActions({ hasRemote, canCreatePr });
  const primaryCommitAction = resolvePrimaryCommitAction(commitDefaultAction, {
    hasRemote,
    canCreatePr,
  });
  const runCommitAction = (action: CommitDefaultAction) => {
    if (action === "commit") return void handleCommit(addAll);
    if (action === "commit-push") return void handleCommit(addAll, true);
    return void handleCommitAndCreatePr(addAll);
  };
  // Picking from the dropdown both runs the action and makes it the new
  // sticky default; pressing the primary button only runs it.
  const selectCommitAction = (action: CommitDefaultAction) => {
    setCommitDefaultAction(action);
    runCommitAction(action);
  };
  // The button claims the live step only for work it started; an unrelated one
  // (the AI generate button) leaves it captioned normally.
  const commitPending = isCommitting || (primaryCommitAction === "commit-push-pr" && prLoading);
  const commitPhase = commitPending ? actionPhase : null;

  return (
    <GitReviewSection gap={1}>
      <div className="relative flex">
        <TextArea
          fullWidth
          autoSize
          maxRows={8}
          aria-label={t`Commit message`}
          placeholder={
            compactLayout
              ? t`Commit message`
              : isAppleClient()
                ? `${t`Commit message`} (⌘⏎)`
                : t`Commit message (Ctrl+Enter)`
          }
          rows={1}
          value={commitMessage}
          className={`lc-commit-message ${
            canGenerateMessage && hasPendingPullStash
              ? "pr-14"
              : canGenerateMessage || hasPendingPullStash
                ? "pr-8"
                : ""
          }`}
          variant="secondary"
          disabled={isCommitting}
          onChange={(e) => {
            setCommitMessage(e.target.value);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
              e.preventDefault();
              if (canRunCommitAction) runCommitAction(primaryCommitAction);
            }
          }}
        />
        {canGenerateMessage && (
          <Tooltip delay={0}>
            <Button
              isIconOnly
              size="sm"
              variant="ghost"
              aria-label={t`Generate commit message`}
              className="lc-commit-field-action lc-commit-generate !absolute top-1.5 right-1 size-6 min-w-0"
              isDisabled={isGenerating || isBusy}
              isPending={isGenerating}
              onPress={() => void handleGenerateMessage()}
            >
              {({ isPending }) =>
                isPending ? <PixelLoader size="xs" /> : <Sparkles className="size-3.5" />
              }
            </Button>
            <Tooltip.Content>
              <Trans>Generate commit message</Trans>
            </Tooltip.Content>
          </Tooltip>
        )}
        {hasPendingPullStash && (
          <Tooltip delay={0}>
            <Button
              isIconOnly
              size="sm"
              variant="ghost"
              aria-label={t`Stashed changes pending`}
              className={`lc-commit-field-action !absolute top-1.5 size-6 min-w-0 text-muted ${
                canGenerateMessage ? "right-8" : "right-1"
              }`}
            >
              <Archive className="size-3.5" />
            </Button>
            <Tooltip.Content>
              <Trans>
                Your local changes are stashed and will be re-applied when you commit or abort this
                merge.
              </Trans>
            </Tooltip.Content>
          </Tooltip>
        )}
      </div>

      <SplitActionButton
        primary={{
          id: primaryCommitAction,
          label: withRepositoryName(t(COMMIT_ACTION_LABELS[primaryCommitAction]), repositoryName),
          icon: COMMIT_ACTION_ICONS[primaryCommitAction],
          isDisabled: !canRunCommitAction,
          isPending: commitPending,
          onAction: () => runCommitAction(primaryCommitAction),
        }}
        status={commitPhase ? <ActionPhaseLabel phase={commitPhase} /> : undefined}
        alternatives={[
          ...availableCommitActions
            .filter((action) => action !== primaryCommitAction)
            .map((action) => ({
              id: action,
              label: withRepositoryName(t(COMMIT_ACTION_LABELS[action]), repositoryName),
              icon: COMMIT_ACTION_ICONS[action],
              isDisabled: !canRunCommitAction,
              onAction: () => selectCommitAction(action),
            })),
          ...otherSteps,
        ]}
        menuLabel={t`Commit options`}
        menuTriggerLabel={t`More commit options`}
        isMenuDisabled={!canRunCommitAction}
      />
    </GitReviewSection>
  );
}
