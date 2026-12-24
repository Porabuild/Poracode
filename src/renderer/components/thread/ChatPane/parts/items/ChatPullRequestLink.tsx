import { GitPullRequest } from "lucide-react";
import { useState, type ReactNode } from "react";
import { useLingui } from "@lingui/react/macro";
import { PrStateIcon } from "@/renderer/components/common/PrStateIcon";
import { shouldOpenChatPullRequests } from "@/renderer/state/chatPullRequestPreference";
import { openChatPullRequest, type PullRequestUrl } from "@/renderer/utils/chatPullRequest";
import { PR_STATUS_LABEL } from "@/renderer/utils/prStatus";
import { openExternalWithFeedback } from "@/renderer/utils/openExternal";
import { ChatLinkBadge } from "./ChatLinkBadge";
import { ChatPullRequestCard } from "./ChatPullRequestCard";
import { fallbackChatLinkLabel, gitHubPullRequestPage } from "./chatLinkLabel";
import { useChatLinkMetadata } from "./useChatLinkMetadata";
import { useChatPullRequest } from "./useChatPullRequest";

export function ChatPullRequestLink(props: {
  href: string;
  destination: URL;
  target: PullRequestUrl;
  threadId: string | undefined;
  resolveTitle: boolean;
  children: ReactNode;
}) {
  const { href, target, threadId, resolveTitle } = props;
  const { t } = useLingui();
  const [previewRequested, setPreviewRequested] = useState(false);
  const { view, unavailable, refresh } = useChatPullRequest(target, threadId);
  const metadata = useChatLinkMetadata(href, unavailable && (resolveTitle || previewRequested));
  const page = gitHubPullRequestPage(metadata?.title ?? null);
  const title = view?.title ?? page.title;

  return (
    <ChatLinkBadge
      pullRequest
      href={href}
      threadId={threadId}
      onPreview={() => {
        setPreviewRequested(true);
        refresh();
      }}
      onOpen={() => {
        if (shouldOpenChatPullRequests() && openChatPullRequest(props.destination, threadId))
          return;
        openExternalWithFeedback(href);
      }}
      icon={
        view ? (
          <span role="img" aria-label={t(PR_STATUS_LABEL[view.phrase])} className="flex size-full">
            <PrStateIcon
              state={view.state}
              isInMergeQueue={view.isInMergeQueue}
              tone={view.tone}
              className="!size-full"
            />
          </span>
        ) : (
          <GitPullRequest className="size-full text-muted" aria-hidden />
        )
      }
      card={
        <ChatPullRequestCard
          target={target}
          view={view}
          page={{ ...page, description: metadata?.description ?? null }}
        />
      }
    >
      {!resolveTitle ? (
        props.children
      ) : title ? (
        <>
          <span className="tabular-nums text-muted">#{target.number}</span> {title}
        </>
      ) : (
        fallbackChatLinkLabel(href)
      )}
    </ChatLinkBadge>
  );
}
