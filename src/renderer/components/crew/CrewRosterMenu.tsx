import { useState } from "react";
import { useLingui } from "@lingui/react/macro";
import { ChevronDown, SlidersHorizontal } from "lucide-react";
import { Button } from "@/renderer/components/common/Button";
import {
  ResponsiveMenuSurface,
  useResponsiveMenu,
} from "@/renderer/components/common/ResponsiveMenuSurface";
import { usePanelStore } from "@/renderer/state/panelStore";
import type { CrewMemberSelection } from "@/shared/crew";
import { CrewRosterPanel } from "./CrewRosterPanel";
import type { CrewRosterModel } from "./crewComposerModel";

export function CrewRosterMenu(props: {
  model: CrewRosterModel;
  isDisabled?: boolean;
  openSignal?: number;
  hideLabelOnWrap?: boolean;
  forceHideLabel?: boolean;
  collapseTier?: number;
  onOpenChange?: (open: boolean) => void;
  onEscapeDismiss?: () => void;
}) {
  const { t } = useLingui();
  const { mobile } = useResponsiveMenu();
  const [isOpen, setIsOpen] = useState(false);
  const isDisabled = props.isDisabled ?? props.model.isDisabled;

  const [previousOpenSignal, setPreviousOpenSignal] = useState({
    signal: props.openSignal,
    disabled: isDisabled,
  });
  if (
    previousOpenSignal.signal !== props.openSignal ||
    previousOpenSignal.disabled !== isDisabled
  ) {
    setPreviousOpenSignal({ signal: props.openSignal, disabled: isDisabled });
    if (props.openSignal !== undefined && props.openSignal > 0 && !isDisabled) setIsOpen(true);
  }

  const settingsOpen = usePanelStore((state) => state.settingsOpen);
  const [previousSettingsOpen, setPreviousSettingsOpen] = useState(settingsOpen);
  if (previousSettingsOpen !== settingsOpen) {
    setPreviousSettingsOpen(settingsOpen);
    if (settingsOpen && isOpen) setIsOpen(false);
  }

  function handleOpenChange(open: boolean) {
    setIsOpen(open);
    props.onOpenChange?.(open);
  }

  const hideLabel = props.hideLabelOnWrap && props.forceHideLabel;
  // Handing a running thread's crew to another provider asks for confirmation
  // in its own dialog, so the roster steps aside instead of staying open behind it.
  const panelModel = props.model.isDraft
    ? props.model
    : {
        ...props.model,
        onLeadChange: (next: CrewMemberSelection) => {
          props.model.onLeadChange(next);
          if (next.agentKind !== props.model.lead.agentKind) handleOpenChange(false);
        },
      };
  const trigger = (
    <Button
      aria-label={t`Crew members`}
      aria-expanded={isOpen}
      isDisabled={isDisabled}
      size="sm"
      variant="ghost"
      className="poracode-composer-menu min-w-0 max-w-full px-2.5"
      {...(mobile ? { onPress: () => handleOpenChange(true) } : {})}
    >
      <SlidersHorizontal className="size-3.5 shrink-0" />
      <span
        data-collapse-tier={props.collapseTier}
        className={`poracode-composer-label-hideable min-w-0 truncate${
          hideLabel ? " is-hidden" : ""
        }`}
      >
        {props.model.summary}
      </span>
      <ChevronDown
        data-collapse-tier={props.collapseTier}
        className={`poracode-composer-label-hideable size-3.5 shrink-0 text-muted${
          hideLabel ? " is-hidden" : ""
        }`}
      />
    </Button>
  );

  return (
    <ResponsiveMenuSurface
      isOpen={isOpen}
      onOpenChange={handleOpenChange}
      onEscapeDismiss={props.onEscapeDismiss}
      dismissOnEscape={(event) => !(event.target instanceof HTMLInputElement)}
      label={props.model.binding.name ?? t`Crew members`}
      hideSheetHeader
      trigger={trigger}
      placement="top start"
      contentClassName="w-[360px] max-w-[calc(100vw-2rem)] p-0"
      dialogClassName="flex max-h-[min(42rem,85vh)] flex-col overflow-y-auto !p-0"
      sheetClassName="m-sheet--crew-roster"
    >
      {() => <CrewRosterPanel model={panelModel} onClose={() => handleOpenChange(false)} />}
    </ResponsiveMenuSurface>
  );
}
