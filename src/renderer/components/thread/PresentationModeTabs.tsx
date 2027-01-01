import { MessageSquare, TerminalSquare } from "lucide-react";
import { useLingui } from "@lingui/react/macro";
import type { ThreadPresentationMode } from "@/shared/contracts";
import { Button } from "@/renderer/components/common/Button";
import { LightballTabs, type LightballTab } from "@/renderer/components/common/LightballTabs";
import { PROJECT_CONTROL_ICON_CLASS } from "./ProjectEnvironmentMenu";

export interface PresentationModeTabsProps {
  presentationMode: ThreadPresentationMode;
  onChange: (next: ThreadPresentationMode) => void;
  /** When false, the CLI tab renders disabled. */
  supportsTerminal: boolean;
  /** When false, the Chat tab renders disabled. */
  supportsGui: boolean;
  /** Phone layout: one compact current-mode toggle instead of the wide two-tab switcher. */
  compact?: boolean;
  className?: string;
}

export function PresentationModeTabs(props: PresentationModeTabsProps) {
  const { presentationMode, onChange, supportsTerminal, supportsGui, compact, className } = props;
  const { t } = useLingui();

  if (compact) {
    const isChat = presentationMode === "gui";
    const Icon = isChat ? MessageSquare : TerminalSquare;
    const label = isChat ? t`Chat` : t`CLI`;
    const next: ThreadPresentationMode = isChat ? "terminal" : "gui";
    const canSwitch = isChat ? supportsTerminal : supportsGui;
    return (
      <div className={`${className ?? ""} flex justify-center`}>
        <Button
          isDisabled={!canSwitch}
          // The visible word names the current surface; the group prefix keeps
          // that word in the accessible name without a pressed state whose
          // meaning would flip with the label (CLI would announce "not pressed").
          aria-label={`${t`Thread mode`}: ${label}`}
          className="poracode-presentation-toggle"
          size="sm"
          variant="ghost"
          onPress={() => onChange(next)}
        >
          <Icon className={PROJECT_CONTROL_ICON_CLASS} aria-hidden />
          <span className="whitespace-nowrap">{label}</span>
        </Button>
      </div>
    );
  }

  const tabs: ReadonlyArray<LightballTab<ThreadPresentationMode>> = [
    {
      id: "gui",
      label: t`Chat`,
      icon: <MessageSquare className={PROJECT_CONTROL_ICON_CLASS} />,
      disabled: !supportsGui,
    },
    {
      id: "terminal",
      label: t`CLI`,
      icon: <TerminalSquare className={PROJECT_CONTROL_ICON_CLASS} />,
      disabled: !supportsTerminal,
    },
  ];

  return (
    <div className={`${className ?? ""} flex justify-center`}>
      <LightballTabs
        tabs={tabs}
        active={presentationMode}
        onChange={onChange}
        ariaLabel={t`Thread mode`}
        className="w-max min-w-[140px] shrink-0 whitespace-nowrap [&_[data-tab-id]]:flex-auto [&_[data-tab-id]]:min-w-[68px]"
        delayActiveText
        shape="rounded"
        transparent
      />
    </div>
  );
}
