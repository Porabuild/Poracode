import { useEffect, useRef, useState } from "react";
import { Dropdown, Label, Tooltip } from "@heroui/react";
import { ArrowRightLeft, MonitorUp } from "lucide-react";
import { Trans, useLingui } from "@lingui/react/macro";
import { ThreadActionIconButton } from "./ThreadActionIconButton";

const HOVER_OPEN_DELAY_MS = 150;
const HOVER_CLOSE_DELAY_MS = 150;

function clearTimerRef(ref: { current: ReturnType<typeof setTimeout> | null }): void {
  if (ref.current !== null) {
    clearTimeout(ref.current);
    ref.current = null;
  }
}

/**
 * Header handoff launcher. With only the provider hand-off it is the plain
 * "Continue in another provider" icon button; once the thread can also move to
 * another machine it becomes one menu offering both, opened by press, keyboard,
 * or pointer hover (same 150 ms open/close delays as the PR checks popover).
 * Only a hover-opened menu closes when the pointer leaves; a menu opened by
 * press or keyboard, or one the user pressed or typed into after hovering it
 * open, stays until an item is picked, Escape, or an outside press.
 */
export function ThreadHandoffMenuButton(props: {
  canContinueInProvider: boolean;
  canMoveToMachine: boolean;
  onContinueInProvider: () => void;
  onMoveToMachine: () => void;
}) {
  const { t } = useLingui();
  const { canContinueInProvider, canMoveToMachine, onContinueInProvider, onMoveToMachine } = props;
  const [isOpen, setIsOpen] = useState(false);
  // A hover-opened menu must not pull focus out of whatever the user is typing in.
  const [openedByHover, setOpenedByHover] = useState(false);
  // Whether pointer leave may still close the menu: true only from a hover open
  // until the user presses or types in it. A ref so a pending close timer reads
  // the current value when it fires.
  const hoverOwnedRef = useRef(false);
  const openTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      clearTimerRef(openTimerRef);
      clearTimerRef(closeTimerRef);
    },
    [],
  );

  if (!canContinueInProvider && !canMoveToMachine) return null;

  if (!canMoveToMachine) {
    return (
      <Tooltip delay={0}>
        <Tooltip.Trigger>
          <ThreadActionIconButton
            aria-label={t`Continue in another provider`}
            className="text-muted/60 hover:text-foreground"
            onPress={onContinueInProvider}
          >
            <ArrowRightLeft className="size-3.5" />
          </ThreadActionIconButton>
        </Tooltip.Trigger>
        <Tooltip.Content>
          <Trans>Continue in another provider</Trans>
        </Tooltip.Content>
      </Tooltip>
    );
  }

  const clearTimers = () => {
    clearTimerRef(openTimerRef);
    clearTimerRef(closeTimerRef);
  };

  const handleMouseEnterTrigger = () => {
    clearTimerRef(closeTimerRef);
    if (isOpen || openTimerRef.current !== null) return;
    openTimerRef.current = setTimeout(() => {
      openTimerRef.current = null;
      hoverOwnedRef.current = true;
      setOpenedByHover(true);
      setIsOpen(true);
    }, HOVER_OPEN_DELAY_MS);
  };

  const handleMouseLeave = () => {
    clearTimers();
    if (!hoverOwnedRef.current) return;
    closeTimerRef.current = setTimeout(() => {
      closeTimerRef.current = null;
      if (!hoverOwnedRef.current) return;
      hoverOwnedRef.current = false;
      setOpenedByHover(false);
      setIsOpen(false);
    }, HOVER_CLOSE_DELAY_MS);
  };

  // A press or key inside a hover-opened menu (or on its trigger) makes it the
  // user's: from then on it no longer closes when the pointer leaves.
  const adoptHoverOpenedMenu = () => {
    hoverOwnedRef.current = false;
    clearTimerRef(closeTimerRef);
  };

  const handleMouseEnterContent = () => {
    clearTimerRef(closeTimerRef);
  };

  const handleOpenChange = (nextOpen: boolean) => {
    clearTimers();
    hoverOwnedRef.current = false;
    setOpenedByHover(false);
    setIsOpen(nextOpen);
  };

  return (
    <Dropdown isOpen={isOpen} onOpenChange={handleOpenChange}>
      <ThreadActionIconButton
        aria-label={t`Hand off thread`}
        className="text-muted/60 hover:text-foreground"
        onHoverStart={handleMouseEnterTrigger}
        onHoverEnd={handleMouseLeave}
        onPressStart={adoptHoverOpenedMenu}
      >
        <ArrowRightLeft className="size-3.5" />
      </ThreadActionIconButton>
      {/* Non-modal, like the PR checks popover: a modal popover's underlay would
          cover the trigger and end the hover the moment the menu opens. */}
      <Dropdown.Popover placement="bottom end" className="min-w-44" isNonModal>
        <div
          onMouseEnter={handleMouseEnterContent}
          onMouseLeave={handleMouseLeave}
          onPointerDownCapture={adoptHoverOpenedMenu}
          onKeyDownCapture={adoptHoverOpenedMenu}
        >
          <Dropdown.Menu
            aria-label={t`Hand off thread`}
            {...(openedByHover ? { autoFocus: false } : {})}
            onAction={(key) => {
              if (key === "continue-in") onContinueInProvider();
              else if (key === "move-to-machine") onMoveToMachine();
            }}
          >
            {canContinueInProvider ? (
              <Dropdown.Item id="continue-in" textValue={t`Continue in another provider`}>
                <ArrowRightLeft className="size-4 shrink-0 text-muted" />
                <Label>{t`Continue in another provider`}</Label>
              </Dropdown.Item>
            ) : null}
            <Dropdown.Item id="move-to-machine" textValue={t`Move to another machine`}>
              <MonitorUp className="size-4 shrink-0 text-muted" />
              <Label>{t`Move to another machine`}</Label>
            </Dropdown.Item>
          </Dropdown.Menu>
        </div>
      </Dropdown.Popover>
    </Dropdown>
  );
}
