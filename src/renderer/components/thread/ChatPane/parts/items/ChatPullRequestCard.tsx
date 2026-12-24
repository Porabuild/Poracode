import type { ReactNode } from "react";
import { Plural, useLingui } from "@lingui/react/macro";
import type { PrAuthor } from "@/shared/contracts";
import { DiffStat } from "@/renderer/components/common/DiffStat";
import { PrStateIcon } from "@/renderer/components/common/PrStateIcon";
import { RelativeTime } from "@/renderer/components/common/RelativeTime";
import type { PullRequestUrl } from "@/renderer/utils/chatPullRequest";
import { PR_STATUS_LABEL, PR_TONE_TEXT_CLASS } from "@/renderer/utils/prStatus";
import { PrAvatar } from "@/renderer/views/PullRequestsOverlay/parts/PrAvatar";
import type { ChatPullRequestView } from "./useChatPullRequest";

/** Hover card for a pull request link. Without live data it shows what the page itself said. */
export function ChatPullRequestCard(props: {
  target: PullRequestUrl;
  view: ChatPullRequestView | null;
  page: { title?: string; author?: string; description?: string | null };
}) {
  const { t } = useLingui();
  const { target, view, page } = props;
  const title = view?.title ?? page.title;
  const author = view?.author ?? (page.author ? { login: page.author } : undefined);
  const facts: Array<{ key: string; content: ReactNode }> = [];
  if (author) {
    const shown = withGitHubAvatar(author);
    facts.push({
      key: "author",
      content: (
        <span className="flex min-w-0 items-center gap-1.5">
          <PrAvatar author={shown} size="xs" />
          <span className="truncate">{shown.login}</span>
        </span>
      ),
    });
  }
  if (view) facts.push({ key: "time", content: <RelativeTime iso={view.at} /> });
  if (view?.size && view.size.additions + view.size.deletions > 0) {
    facts.push({
      key: "diff",
      content: (
        <DiffStat
          insertions={view.size.additions}
          deletions={view.size.deletions}
          className="inline-flex items-center gap-1 font-medium"
        />
      ),
    });
  }
  if (view?.size) {
    facts.push({
      key: "files",
      content: <Plural value={view.size.changedFiles} one="# file" other="# files" />,
    });
  }

  return (
    <div className="flex w-72 max-w-full flex-col gap-1.5 text-xs text-muted">
      {title ? (
        <div className="line-clamp-3 text-sm font-medium leading-snug text-foreground">{title}</div>
      ) : null}
      <div className="truncate tabular-nums">
        {target.repository} #{target.number}
      </div>
      {!view && page.description ? (
        <div className="line-clamp-3 leading-snug">{page.description}</div>
      ) : null}
      {facts.length > 0 ? (
        <div className="flex min-w-0 items-center gap-1.5 whitespace-nowrap tabular-nums">
          {facts.map((fact, index) => (
            <span
              key={fact.key}
              className={`flex items-center gap-1.5 ${fact.key === "author" ? "min-w-0" : "shrink-0"}`}
            >
              {index > 0 ? (
                <span aria-hidden className="text-muted/50">
                  ·
                </span>
              ) : null}
              {fact.content}
            </span>
          ))}
        </div>
      ) : null}
      {view ? (
        <span
          className={`mt-0.5 inline-flex w-fit items-center gap-1 rounded-3xl bg-current/12 px-1.5 py-1 text-[11px] font-medium leading-none ${PR_TONE_TEXT_CLASS[view.tone]}`}
        >
          <PrStateIcon
            state={view.state}
            isInMergeQueue={view.isInMergeQueue}
            tone={view.tone}
            size={12}
          />
          {t(PR_STATUS_LABEL[view.phrase])}
        </span>
      ) : null}
    </div>
  );
}

/** `gh pr view` names the author but leaves out the avatar. Apps ("app/name") have no public one. */
function withGitHubAvatar(author: PrAuthor): PrAuthor {
  if (author.login.startsWith("app/")) return { ...author, login: author.login.slice(4) };
  if (author.avatarUrl || !/^[\w-]+$/u.test(author.login)) return author;
  return { ...author, avatarUrl: `https://github.com/${author.login}.png?size=40` };
}
