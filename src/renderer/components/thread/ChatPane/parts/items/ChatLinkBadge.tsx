import { Link, Tooltip } from "@heroui/react";
import type { ReactNode } from "react";

/** Inline badge and hover card shared by every web link in chat. */
export function ChatLinkBadge(props: {
  href: string;
  threadId: string | undefined;
  icon: ReactNode;
  children: ReactNode;
  card: ReactNode;
  pullRequest?: boolean;
  onPreview: () => void;
  onOpen: () => void;
}) {
  const { pullRequest = false } = props;
  return (
    <Tooltip delay={500} closeDelay={100}>
      <Tooltip.Trigger
        render={(triggerProps) => <span {...triggerProps} />}
        className="max-w-full align-baseline"
        tabIndex={-1}
        role="none"
      >
        <Link
          href={props.href}
          data-chat-link={props.threadId ?? ""}
          rel="noreferrer noopener"
          className={`poracode-inline-path-chip no-underline ${pullRequest ? "poracode-inline-path-chip--pull-request" : ""}`}
          onMouseEnter={props.onPreview}
          onFocus={props.onPreview}
          onClick={(event) => {
            event.preventDefault();
            props.onOpen();
          }}
        >
          <span className="poracode-inline-path-chip__icon inline-flex items-center justify-center">
            {props.icon}
          </span>{" "}
          <span className="poracode-inline-path-chip__name">{props.children}</span>
        </Link>
      </Tooltip.Trigger>
      <Tooltip.Content
        showArrow={!pullRequest}
        placement={pullRequest ? "top start" : "top"}
        className="pointer-events-none max-w-xs p-3"
      >
        {pullRequest ? null : <Tooltip.Arrow />}
        {props.card}
      </Tooltip.Content>
    </Tooltip>
  );
}
