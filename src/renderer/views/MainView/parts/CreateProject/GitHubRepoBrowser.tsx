import { useRef } from "react";
import { ChevronDown, Lock } from "lucide-react";
import { Button, Dropdown, Label, SearchField } from "@heroui/react";
import { Trans, useLingui } from "@lingui/react/macro";
import type { GitHubAccount, GitHubRepoSummary } from "@/shared/contracts";
import { ContentSurface, PixelLoader } from "@/renderer/components/common";
import { GitHubMark } from "@/renderer/components/common/BrandIcons";
import { useScrollFade } from "@/renderer/hooks/useScrollFade";
import { formatRelativeTime } from "@/renderer/utils/formatTime";

function accountKey(account: GitHubAccount): string {
  return `${account.host}\n${account.login}`;
}

/** The signed-in GitHub CLI account being browsed; a menu when there are several. */
export function GitHubAccountPicker(props: {
  accounts: GitHubAccount[];
  selectedAccount: GitHubAccount | null;
  onSelectAccount: (account: GitHubAccount) => void;
}) {
  const { t } = useLingui();
  const { accounts, selectedAccount } = props;

  if (accounts.length === 0) return null;
  if (accounts.length === 1) {
    return <span className="min-w-0 truncate text-xs text-muted">{selectedAccount?.login}</span>;
  }

  return (
    <Dropdown>
      <Button aria-label={t`Account`} variant="ghost" size="sm" className="min-w-0 gap-1.5">
        <span className="truncate">{selectedAccount?.login ?? t`Select account`}</span>
        <ChevronDown className="size-3.5 shrink-0 text-muted" />
      </Button>
      <Dropdown.Popover placement="bottom end" className="min-w-(--trigger-width)">
        <Dropdown.Menu
          aria-label={t`Account options`}
          selectionMode="single"
          selectedKeys={selectedAccount ? [accountKey(selectedAccount)] : []}
          onAction={(key) => {
            const next = accounts.find((account) => accountKey(account) === key);
            if (next) props.onSelectAccount(next);
          }}
        >
          {accounts.map((account) => (
            <Dropdown.Item
              key={accountKey(account)}
              id={accountKey(account)}
              textValue={account.login}
            >
              <GitHubMark className="size-4 shrink-0 text-muted" />
              <Label>{account.login}</Label>
              <span className="ml-auto text-[10px] text-muted/70">{account.host}</span>
            </Dropdown.Item>
          ))}
        </Dropdown.Menu>
      </Dropdown.Popover>
    </Dropdown>
  );
}

/**
 * Search plus the account's repositories. The list surface always fills the
 * space it is given, so loading, empty and error states never move the fields
 * below it.
 */
export function GitHubRepoBrowser(props: {
  accounts: GitHubAccount[] | null;
  repos: GitHubRepoSummary[] | null;
  reposError: string | null;
  filteredRepos: GitHubRepoSummary[];
  repoSearch: string;
  onSearch: (value: string) => void;
  selectedRepoId: string | null;
  onSelectRepo: (repo: GitHubRepoSummary) => void;
  onSwitchToUrl: () => void;
}) {
  const { t } = useLingui();

  return (
    <>
      <SearchField
        aria-label={t`Search repositories`}
        value={props.repoSearch}
        onChange={props.onSearch}
        isDisabled={!props.repos?.length}
        className="shrink-0"
      >
        <SearchField.Group>
          <SearchField.SearchIcon />
          <SearchField.Input placeholder={t`Search repositories…`} />
          <SearchField.ClearButton aria-label={t`Clear search`} />
        </SearchField.Group>
      </SearchField>
      <ContentSurface className="flex min-h-40 flex-1 flex-col overflow-hidden text-xs">
        <RepoListContent {...props} />
      </ContentSurface>
    </>
  );
}

function RepoListContent(props: Parameters<typeof GitHubRepoBrowser>[0]) {
  const { t } = useLingui();
  const rowsRef = useRef<HTMLDivElement>(null);
  const { setScrollContainer, scrollFadeStyle } = useScrollFade({
    contentRef: rowsRef,
    maxFadePx: 16,
  });

  if (props.accounts?.length === 0) {
    return (
      <div className="flex flex-1 items-center justify-center px-6 text-center text-muted">
        <p>
          <Trans>
            No GitHub CLI accounts found. Sign in with{" "}
            <code className="rounded bg-content2 px-1 py-0.5">gh auth login</code>, or{" "}
            <button
              type="button"
              className="text-accent underline-offset-2 hover:underline"
              onClick={props.onSwitchToUrl}
            >
              paste a clone URL
            </button>
            .
          </Trans>
        </p>
      </div>
    );
  }

  if (props.reposError) {
    return (
      <p
        role="alert"
        className="m-auto max-h-full overflow-y-auto break-words p-4 text-center text-danger"
      >
        {props.reposError}
      </p>
    );
  }

  if (props.accounts === null || props.repos === null) {
    return (
      <div
        role="status"
        aria-label={props.accounts === null ? t`Loading accounts…` : t`Loading…`}
        className="flex flex-1 items-center justify-center"
      >
        <PixelLoader size="md" className="text-muted" />
      </div>
    );
  }

  if (props.filteredRepos.length === 0) {
    return (
      <p className="m-auto p-4 text-center text-muted">
        {props.repos.length === 0 ? t`No repositories found.` : t`No matches.`}
      </p>
    );
  }

  return (
    <div
      ref={setScrollContainer}
      style={scrollFadeStyle}
      className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden p-1"
    >
      <div ref={rowsRef} className="flex flex-col gap-px">
        {props.filteredRepos.map((repo) => {
          const selected = repo.nameWithOwner === props.selectedRepoId;
          return (
            <button
              key={repo.nameWithOwner}
              type="button"
              aria-pressed={selected}
              onClick={() => props.onSelectRepo(repo)}
              className={`flex w-full shrink-0 flex-col gap-0.5 rounded-3xl px-2.5 py-1.5 text-left transition-colors ${
                selected ? "bg-[var(--row-active)]" : "hover:bg-[var(--row-hover)]"
              }`}
            >
              <span className="flex w-full min-w-0 items-center gap-1.5">
                <span className="truncate font-medium text-foreground">{repo.nameWithOwner}</span>
                {repo.isPrivate ? <Lock className="size-3 shrink-0 text-muted" /> : null}
                {repo.pushedAt ? (
                  <span className="ml-auto shrink-0 pl-2 text-[10px] text-muted tabular-nums">
                    {formatRelativeTime(repo.pushedAt)}
                  </span>
                ) : null}
              </span>
              {/* Keep every row two lines tall so the list reads evenly. */}
              <span className="w-full truncate text-[11px] text-muted">
                {repo.description || t`No description`}
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}
