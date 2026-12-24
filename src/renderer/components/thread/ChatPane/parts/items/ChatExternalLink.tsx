import { Globe } from "lucide-react";
import { useState, type ReactNode } from "react";
import { GitHubMark } from "@/renderer/components/common/BrandIcons";
import { parsePullRequestUrl } from "@/renderer/utils/chatPullRequest";
import { useChatPaneActions } from "../../chatPaneActionsContext";
import { openExternalWithFeedback } from "@/renderer/utils/openExternal";
import { ChatLinkBadge } from "./ChatLinkBadge";
import { ChatPullRequestLink } from "./ChatPullRequestLink";
import { resolvedChatLinkLabel } from "./chatLinkLabel";
import { useChatLinkMetadata } from "./useChatLinkMetadata";

interface ChatExternalLinkProps {
  href: string;
  children: ReactNode;
  resolveTitle?: boolean;
}

export function ChatExternalLink({ href, children, resolveTitle = false }: ChatExternalLinkProps) {
  const threadId = useChatPaneActions()?.threadId;
  const destination = webDestination(href);
  const pullRequest = destination ? parsePullRequestUrl(destination) : null;
  // Only pull request links follow project and git state; other links subscribe to nothing.
  return destination && pullRequest ? (
    <ChatPullRequestLink
      href={href}
      destination={destination}
      target={pullRequest}
      threadId={threadId}
      resolveTitle={resolveTitle}
    >
      {children}
    </ChatPullRequestLink>
  ) : (
    <ChatWebLink
      href={href}
      destination={destination}
      threadId={threadId}
      resolveTitle={resolveTitle}
    >
      {children}
    </ChatWebLink>
  );
}

function ChatWebLink(props: {
  href: string;
  destination: URL | null;
  threadId: string | undefined;
  resolveTitle: boolean;
  children: ReactNode;
}) {
  const { href, destination, resolveTitle } = props;
  const [previewRequested, setPreviewRequested] = useState(false);
  const metadata = useChatLinkMetadata(
    href,
    destination !== null && (resolveTitle || previewRequested),
  );
  const isGitHub = destination?.hostname.toLowerCase() === "github.com";
  const faviconUrls =
    destination && !isGitHub
      ? [
          new URL("/favicon.ico", destination.origin).href,
          `https://www.google.com/s2/favicons?domain=${encodeURIComponent(destination.host)}&sz=64`,
        ]
      : [];
  const [faviconAttempt, setFaviconAttempt] = useState<{ href: string; index: number } | null>(
    null,
  );
  const faviconIndex = faviconAttempt?.href === href ? faviconAttempt.index : 0;
  const faviconUrl = faviconUrls[faviconIndex];
  const previewTitle = resolvedChatLinkLabel(metadata?.title ?? null, href);

  return (
    <ChatLinkBadge
      href={href}
      threadId={props.threadId}
      onPreview={() => setPreviewRequested(true)}
      onOpen={() => openExternalWithFeedback(href)}
      icon={
        isGitHub ? (
          <GitHubMark className="size-full text-foreground" />
        ) : faviconUrl ? (
          <img
            src={faviconUrl}
            alt=""
            className="size-full rounded-[2px] bg-transparent object-contain"
            style={{
              filter:
                "drop-shadow(0 0 1px color-mix(in oklab, var(--foreground) 35%, transparent))",
            }}
            loading="lazy"
            draggable={false}
            referrerPolicy="no-referrer"
            onError={() => setFaviconAttempt({ href, index: faviconIndex + 1 })}
          />
        ) : (
          <Globe className="size-full text-accent/70" aria-hidden />
        )
      }
      card={
        <div className="flex flex-col gap-1.5">
          <div className="text-sm font-medium text-foreground">{previewTitle}</div>
          {metadata?.description ? (
            <div className="line-clamp-3 text-xs leading-snug text-muted">
              {metadata.description}
            </div>
          ) : null}
          <div className="line-clamp-2 break-all text-[11px] leading-snug text-muted/70">
            {href}
          </div>
        </div>
      }
    >
      {resolveTitle ? previewTitle : props.children}
    </ChatLinkBadge>
  );
}

function webDestination(href: string): URL | null {
  try {
    const url = new URL(href);
    return url.protocol === "http:" || url.protocol === "https:" ? url : null;
  } catch {
    return null;
  }
}
