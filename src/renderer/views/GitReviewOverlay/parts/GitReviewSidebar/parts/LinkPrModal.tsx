import { useState } from "react";
import { Button, Label, Modal, SearchField } from "@heroui/react";
import { Input } from "@/renderer/components/common/Input";
import { Trans, useLingui } from "@lingui/react/macro";
import type { Project, PullRequestSummary, ThreadPullRequestLink } from "@/shared/contracts";
import { PixelLoader } from "@/renderer/components/common";
import { ContentSurface } from "@/renderer/components/common/ContentSurface";
import { PrStateIcon } from "@/renderer/components/common/PrStateIcon";
import type { LinkablePullRequests } from "@/renderer/hooks/useLinkablePullRequests";
import { useScrollFade } from "@/renderer/hooks/useScrollFade";
import { threadPrLinkFromSummary } from "@/renderer/actions/threadPrActions";

export interface LinkPrModalProps {
  isOpen: boolean;
  onOpenChange: (open: boolean) => void;
  project: Project;
  repository?: string | undefined;
  linkable: LinkablePullRequests;
  linkedNumbers: ReadonlySet<number>;
  onLink: (link: ThreadPullRequestLink) => Promise<void>;
}

function parsePrNumberOrUrl(
  raw: string,
): { number: number; url?: string; repository?: string } | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const numMatch = trimmed.match(/^#?(\d+)$/u);
  if (numMatch) {
    const number = Number(numMatch[1]);
    return Number.isSafeInteger(number) && number > 0 ? { number } : null;
  }
  const match = trimmed.match(
    /^https?:\/\/[^/]+\/(.+?)\/(?:-\/)?(?:pull|merge_requests|pull-requests)\/(\d+)/u,
  );
  if (match) {
    const number = Number(match[2]);
    if (Number.isSafeInteger(number) && number > 0) {
      return { repository: match[1]!, number, url: trimmed };
    }
  }
  return null;
}

export function LinkPrModal({
  isOpen,
  onOpenChange,
  project,
  repository,
  linkable,
  linkedNumbers,
  onLink,
}: LinkPrModalProps) {
  const availablePullRequests = linkable.pullRequests;
  const { t } = useLingui();
  const [query, setQuery] = useState("");
  const [manualValue, setManualValue] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const { setScrollContainer, scrollFadeStyle } = useScrollFade({ maxFadePx: 16 });

  const normalizedQuery = query.trim().toLowerCase();
  const filtered = availablePullRequests.filter((item) => {
    if (linkedNumbers.has(item.pr.number)) return false;
    if (!normalizedQuery) return true;
    return (
      `#${item.pr.number}`.includes(normalizedQuery) ||
      item.pr.title.toLowerCase().includes(normalizedQuery) ||
      item.headBranch.toLowerCase().includes(normalizedQuery)
    );
  });

  async function handleSelect(summary: PullRequestSummary) {
    setSubmitting(true);
    setError(null);
    try {
      await onLink(threadPrLinkFromSummary({ projectId: project.id, summary, source: "manual" }));
      onOpenChange(false);
      setQuery("");
      setManualValue("");
    } catch (err) {
      setError(err instanceof Error ? err.message : t`Could not link pull request.`);
    } finally {
      setSubmitting(false);
    }
  }

  async function handleManualLink() {
    const parsed = parsePrNumberOrUrl(manualValue);
    if (!parsed) {
      setError(t`Enter a pull request number or URL.`);
      return;
    }
    const existing = availablePullRequests.find(
      (item) =>
        item.pr.number === parsed.number &&
        (!parsed.repository ||
          item.repository.trim().toLowerCase() === parsed.repository.trim().toLowerCase()),
    );
    if (existing) {
      await handleSelect(existing);
      return;
    }
    const resolvedRepo = parsed.repository ?? repository ?? "";
    if (!resolvedRepo) {
      setError(t`Could not determine repository. Paste the full pull request URL.`);
      return;
    }
    let fallbackOrigin = "https://github.com";
    const sampleUrl = availablePullRequests.find((item) => item.pr.url)?.pr.url;
    if (sampleUrl) {
      try {
        fallbackOrigin = new URL(sampleUrl).origin;
      } catch {
        // Keep default origin if sample URL is malformed.
      }
    }
    const fallbackPath = fallbackOrigin.includes("gitlab") ? "merge_requests" : "pull";
    const now = new Date().toISOString();
    setSubmitting(true);
    setError(null);
    try {
      await onLink({
        projectId: project.id,
        repository: resolvedRepo,
        number: parsed.number,
        url: parsed.url ?? `${fallbackOrigin}/${resolvedRepo}/${fallbackPath}/${parsed.number}`,
        source: "manual",
        state: "open",
        isDraft: false,
        linkedAt: now,
        updatedAt: now,
      });
      onOpenChange(false);
      setQuery("");
      setManualValue("");
    } catch (err) {
      setError(err instanceof Error ? err.message : t`Could not link pull request.`);
    } finally {
      setSubmitting(false);
    }
  }

  function handleOpenChange(open: boolean) {
    if (!open) {
      setQuery("");
      setManualValue("");
      setError(null);
    }
    onOpenChange(open);
  }

  return (
    <Modal.Backdrop isOpen={isOpen} onOpenChange={handleOpenChange}>
      <Modal.Container>
        <Modal.Dialog className="sm:max-w-md">
          <Modal.CloseTrigger />
          <Modal.Header>
            <Modal.Heading>
              <Trans>Link pull request</Trans>
            </Modal.Heading>
          </Modal.Header>
          <Modal.Body className="flex flex-col gap-3">
            {linkable.loading ? (
              <div
                role="status"
                aria-label={t`Loading pull requests`}
                className="flex justify-center py-4"
              >
                <PixelLoader size="sm" />
              </div>
            ) : null}
            {linkable.error ? <p className="text-xs text-danger">{linkable.error}</p> : null}
            {availablePullRequests.length > 0 && (
              <SearchField value={query} onChange={setQuery} aria-label={t`Search pull requests`}>
                <SearchField.Group>
                  <SearchField.SearchIcon />
                  <SearchField.Input placeholder={t`Filter by #number, title, or branch`} />
                  <SearchField.ClearButton />
                </SearchField.Group>
              </SearchField>
            )}
            {filtered.length > 0 && (
              <ContentSurface variant="panel" className="overflow-hidden">
                <div
                  ref={setScrollContainer}
                  style={scrollFadeStyle}
                  className="flex max-h-56 flex-col gap-0.5 overflow-y-auto overflow-x-hidden p-1"
                >
                  {filtered.slice(0, 30).map((item) => {
                    const isQueued = Boolean(item.pr.isInMergeQueue && item.pr.state === "open");
                    const queuePos = item.pr.mergeQueue?.position;
                    return (
                      <button
                        key={`${item.repository}#${item.pr.number}`}
                        type="button"
                        disabled={submitting}
                        onClick={() => void handleSelect(item)}
                        className="flex w-full items-start gap-2 rounded-3xl px-2.5 py-1.5 text-left text-xs transition-colors hover:bg-[var(--row-hover)] disabled:opacity-50"
                      >
                        <PrStateIcon
                          state={item.pr.state}
                          isDraft={item.pr.isDraft}
                          isInMergeQueue={isQueued}
                          size={14}
                          className="mt-0.5 shrink-0"
                        />
                        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                          <span className="flex min-w-0 items-center gap-2">
                            <span className="min-w-0 flex-1 truncate font-medium text-foreground">
                              {item.pr.title}
                            </span>
                            <span className="shrink-0 tabular-nums text-muted">
                              #{item.pr.number}
                            </span>
                          </span>
                          <span className="flex min-w-0 items-center gap-1.5">
                            <span className="min-w-0 truncate font-mono text-[10px] text-muted">
                              {item.headBranch}
                            </span>
                            {isQueued ? (
                              <span className="inline-flex shrink-0 items-center rounded-2xl border border-warning/25 bg-warning/12 px-1.5 py-0.5 text-[10px] font-medium leading-none text-warning tabular-nums">
                                {queuePos && queuePos > 0 ? (
                                  <Trans>Queued #{queuePos}</Trans>
                                ) : (
                                  <Trans>Queued</Trans>
                                )}
                              </span>
                            ) : null}
                          </span>
                        </span>
                      </button>
                    );
                  })}
                </div>
              </ContentSurface>
            )}
            {availablePullRequests.length > 0 && filtered.length === 0 && normalizedQuery && (
              <p className="py-2 text-center text-xs text-muted">
                <Trans>No matching pull requests.</Trans>
              </p>
            )}
            <div className="flex flex-col gap-1">
              <Label htmlFor="manual-pr-link" className="text-xs text-muted">
                <Trans>Or enter a PR number or URL</Trans>
              </Label>
              <Input
                id="manual-pr-link"
                value={manualValue}
                onChange={(e) => {
                  setManualValue(e.target.value);
                  setError(null);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && manualValue.trim() && !submitting) {
                    e.preventDefault();
                    void handleManualLink();
                  }
                }}
                placeholder={t`#123 or https://github.com/owner/repo/pull/123`}
              />
            </div>
            {error && <p className="text-xs text-danger">{error}</p>}
          </Modal.Body>
          <Modal.Footer>
            <Button slot="close" variant="ghost" className="text-muted">
              <Trans>Cancel</Trans>
            </Button>
            <Button
              variant="tertiary"
              isPending={submitting}
              isDisabled={!manualValue.trim()}
              onPress={() => void handleManualLink()}
            >
              <Trans>Link</Trans>
            </Button>
          </Modal.Footer>
        </Modal.Dialog>
      </Modal.Container>
    </Modal.Backdrop>
  );
}
