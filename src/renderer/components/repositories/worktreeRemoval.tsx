import { useEffect, useState } from "react";
import { Plural, Trans, useLingui } from "@lingui/react/macro";
import { useProjectRepositories } from "@/renderer/hooks/useProjectRepositories";
import {
  findWorkAtRisk,
  mayHoldRepositories,
  type WorktreeRemovalFindings,
} from "@/renderer/state/projectRepositories/worktreeRemoval";
import { useProjectRepositoriesStore } from "@/renderer/state/projectRepositories/projectRepositoriesStore";
import { useWorktreeRepositoriesStore } from "@/renderer/state/projectRepositories/worktreeRepositoriesStore";
import { RepositoryFact } from "./RepositoryFact";

interface WorktreeRemovalCheck {
  /** False for a project with one repository, whose dialog stays as it is. */
  readonly applies: boolean;
  readonly isChecking: boolean;
  readonly findings: WorktreeRemovalFindings;
}

const NOTHING: WorktreeRemovalFindings = { atRisk: [] };

/**
 * Asks the host what removing this worktree would lose, while its dialog is
 * open. `hasWorkAtRisk` is set when the host already refused for that reason.
 */
export function useWorktreeRemovalCheck(
  projectId: string | undefined,
  worktreePath: string | undefined,
  hasWorkAtRisk = false,
): WorktreeRemovalCheck {
  const { loading } = useProjectRepositories(worktreePath ? projectId : undefined);
  // The answer comes from both stores, so a change in either one asks again.
  const read = () =>
    projectId && worktreePath ? mayHoldRepositories(projectId, worktreePath) : undefined;
  const byProject = useProjectRepositoriesStore(read);
  const byWorktree = useWorktreeRepositoriesStore(read);
  const mayHold = (hasWorkAtRisk && worktreePath !== undefined) || byProject || byWorktree;
  const key = mayHold ? `${projectId}\u0000${worktreePath}` : undefined;
  const [answer, setAnswer] = useState<{ key: string; findings: WorktreeRemovalFindings }>();
  // A dialog that opens again must look again.
  if (answer && answer.key !== key) setAnswer(undefined);
  useEffect(() => {
    if (!key || !projectId || !worktreePath) return;
    let isCurrent = true;
    void findWorkAtRisk(projectId, worktreePath).then((findings) => {
      if (isCurrent) setAnswer({ key, findings });
    });
    return () => {
      isCurrent = false;
    };
  }, [key, projectId, worktreePath]);
  return {
    applies: key !== undefined,
    isChecking: key ? answer === undefined : mayHold === undefined && loading,
    findings: answer?.findings ?? NOTHING,
  };
}

/** The work a removal would lose and the folders it leaves, by repository. */
export function WorktreeRemovalRisk(props: { findings: WorktreeRemovalFindings }) {
  const { failure, atRisk, kept = [] } = props.findings;
  const { t } = useLingui();
  if (failure) {
    const name = failure.repositoryName;
    return (
      <p role="alert" className="text-warning">
        {name === undefined
          ? t`Couldn't check for work that has not been pushed.`
          : t`Couldn't check ${name} for work that has not been pushed.`}
      </p>
    );
  }
  if (atRisk.length === 0 && kept.length === 0) return null;
  return (
    <div className="flex flex-col gap-2">
      {atRisk.length > 0 ? (
        <p className="text-foreground">
          <Trans>This work has not been pushed.</Trans>
        </p>
      ) : null}
      <div
        role="list"
        aria-label={t`Repositories`}
        className="flex max-h-60 flex-col gap-1 overflow-y-auto"
      >
        {atRisk.map((entry) => (
          <RepositoryFact key={entry.repositoryId} name={entry.name}>
            <RiskText uncommitted={entry.uncommitted} unpushed={entry.unpushed} />
            {entry.kept ? (
              <>
                {" · "}
                <Trans>Folder stays</Trans>
              </>
            ) : null}
          </RepositoryFact>
        ))}
        {kept.map((entry) => (
          <RepositoryFact key={entry.repositoryId} name={entry.name}>
            <Trans>Folder stays</Trans>
          </RepositoryFact>
        ))}
      </div>
    </div>
  );
}

function RiskText(props: { uncommitted: number; unpushed: number }) {
  const files = <Plural value={props.uncommitted} one="# changed file" other="# changed files" />;
  const commits = <Plural value={props.unpushed} one="# commit" other="# commits" />;
  if (props.unpushed === 0) return files;
  if (props.uncommitted === 0) return commits;
  return (
    <>
      {commits}, {files}
    </>
  );
}
