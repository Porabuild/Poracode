import { useEffect, useRef, useState } from "react";
import { Button, Popover } from "@heroui/react";
import { AlertTriangle, ArrowLeft, Check, ChevronDown, Search } from "lucide-react";
import { Trans, useLingui } from "@lingui/react/macro";
import { baseAgentKind, isAgentProfileKind, type AgentStatus } from "@/shared/contracts";
import { useCompactLayout } from "@/renderer/adaptiveLayout";
import { useMenuSearchAutofocus } from "@/renderer/components/common/ProviderModelMenu/parts/useMenuSearchAutofocus";
import { ProviderIcon } from "@/renderer/components/providers/ProviderIcon";
import { providerProfileDisplayName } from "@/renderer/components/providers/providerManifest";
import {
  matchesProviderQuery,
  useMachineOrderedProviders,
} from "../../machineScope/useMachineProviders";

function SwitcherOptionRow(props: {
  ref?: React.Ref<HTMLButtonElement>;
  agent: AgentStatus;
  displayLabel: string;
  isSelected: boolean;
  isHighlighted: boolean;
  needsAttention: boolean;
  disabled?: boolean;
  onHighlight: () => void;
  onSelect: () => void;
}) {
  const {
    ref,
    agent,
    displayLabel,
    isSelected,
    isHighlighted,
    needsAttention,
    disabled = false,
    onHighlight,
    onSelect,
  } = props;
  const isProfile = isAgentProfileKind(agent.kind);
  return (
    <button
      ref={ref}
      type="button"
      aria-current={isSelected ? "page" : undefined}
      data-highlighted={isHighlighted || undefined}
      onMouseEnter={onHighlight}
      onClick={onSelect}
      className={`flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs transition-colors hover:bg-[var(--row-hover)] [html[data-compact-layout]_&]:min-h-11 ${
        isSelected
          ? "bg-[var(--row-active)] font-medium text-foreground"
          : isHighlighted
            ? "bg-[var(--row-hover)] text-foreground"
            : "text-foreground"
      } ${disabled ? "opacity-55" : ""}`}
    >
      <span aria-hidden="true" className="flex shrink-0 items-center">
        <ProviderIcon
          kind={agent.kind}
          {...(agent.icon ? { icon: agent.icon } : {})}
          fallbackLabel={agent.label}
          className="size-3.5 shrink-0"
        />
      </span>
      <span className="min-w-0 flex-1 truncate">{displayLabel}</span>
      {isProfile ? (
        <span className="shrink-0 rounded bg-[var(--surface-hover)] px-1.5 py-0.5 text-[10px] font-medium text-muted">
          <Trans>Profile</Trans>
        </span>
      ) : null}
      {needsAttention ? (
        <AlertTriangle className="size-3.5 shrink-0 text-warning" aria-hidden="true" />
      ) : null}
      {isSelected ? (
        <Check className="size-3.5 shrink-0 text-foreground" aria-hidden="true" />
      ) : null}
    </button>
  );
}

/**
 * Column-aligned breadcrumb and searchable quick-switcher for individual agent
 * settings pages (`← Agents / [Base /] [Agent ▾]`).
 */
export function AgentBreadcrumbBar(props: {
  agentKind: string;
  agentLabel: string;
  onBackToAgents?: (() => void) | undefined;
  onSelectAgent?: ((kind: string) => void) | undefined;
}) {
  if (!props.onBackToAgents && !props.onSelectAgent) return null;
  return <AgentBreadcrumbBarContent {...props} />;
}

function AgentBreadcrumbBarContent(props: {
  agentKind: string;
  agentLabel: string;
  onBackToAgents?: (() => void) | undefined;
  onSelectAgent?: ((kind: string) => void) | undefined;
}) {
  const { t } = useLingui();
  const compactLayout = useCompactLayout();
  const [isOpen, setIsOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [highlightedIndex, setHighlightedIndex] = useState(-1);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const optionRefs = useRef<(HTMLButtonElement | null)[]>([]);

  useMenuSearchAutofocus(isOpen, compactLayout, searchInputRef);

  const { byKind, orderedAgents, activeAgents, disabledAgents, attentionKinds } =
    useMachineOrderedProviders();

  const isProfile = isAgentProfileKind(props.agentKind);
  const baseKind = baseAgentKind(props.agentKind);
  const baseAgent = isProfile ? byKind.get(baseKind) : undefined;
  const currentAgent = byKind.get(props.agentKind);
  // The provider crumb carries the icon; the profile after it is only a name.
  const showBaseCrumb = baseAgent !== undefined && props.onSelectAgent !== undefined;
  const currentSwitchLabel = baseAgent
    ? providerProfileDisplayName(props.agentLabel, props.agentKind)
    : props.agentLabel;

  const normalizedQuery = query.trim().toLowerCase();
  const activeOptions = activeAgents.filter((agent) =>
    matchesProviderQuery(agent, normalizedQuery),
  );
  const disabledOptions = disabledAgents.filter((agent) =>
    matchesProviderQuery(agent, normalizedQuery),
  );
  const allOptions = [...activeOptions, ...disabledOptions];
  const activeHighlight =
    highlightedIndex >= 0 && highlightedIndex < allOptions.length ? highlightedIndex : -1;

  useEffect(() => {
    if (!isOpen || activeHighlight < 0) return;
    optionRefs.current[activeHighlight]?.scrollIntoView({ block: "nearest" });
  }, [isOpen, activeHighlight]);

  const selectAgent = (kind: string) => {
    setIsOpen(false);
    setQuery("");
    setHighlightedIndex(-1);
    props.onSelectAgent?.(kind);
  };

  return (
    <nav
      aria-label={t`Agent navigation`}
      className="mb-4 flex min-w-0 flex-wrap items-center gap-1 text-xs text-muted"
    >
      {!compactLayout && props.onBackToAgents ? (
        <>
          <Button
            size="sm"
            variant="ghost"
            className="-ml-2 h-7 min-h-7 shrink-0 gap-1.5 px-2 text-xs text-muted hover:text-foreground"
            onPress={props.onBackToAgents}
          >
            <ArrowLeft className="size-3.5 shrink-0" />
            <Trans>Agents</Trans>
          </Button>
          <span className="shrink-0 text-muted/45" aria-hidden="true">
            /
          </span>
        </>
      ) : null}

      {baseAgent && showBaseCrumb ? (
        <>
          <Button
            size="sm"
            variant="ghost"
            className="h-7 min-h-7 shrink-0 gap-1.5 px-1.5 text-xs text-muted hover:text-foreground [html[data-compact-layout]_&]:min-h-9"
            onPress={() => props.onSelectAgent?.(baseKind)}
          >
            <ProviderIcon
              kind={baseKind}
              {...(baseAgent.icon ? { icon: baseAgent.icon } : {})}
              fallbackLabel={baseAgent.label}
              className="size-3.5 shrink-0"
            />
            <span className="truncate">{baseAgent.label}</span>
          </Button>
          <span className="shrink-0 text-muted/45" aria-hidden="true">
            /
          </span>
        </>
      ) : null}

      {props.onSelectAgent && orderedAgents.length > 0 ? (
        <Popover
          isOpen={isOpen}
          onOpenChange={(open) => {
            setIsOpen(open);
            setHighlightedIndex(-1);
            if (!open) setQuery("");
          }}
        >
          <Popover.Trigger>
            <Button
              size="sm"
              variant="ghost"
              aria-label={t`Switch agent`}
              className="h-7 min-h-7 min-w-0 max-w-full gap-1.5 px-2 text-xs font-medium text-foreground [html[data-compact-layout]_&]:min-h-9"
            >
              {showBaseCrumb ? null : (
                <ProviderIcon
                  kind={props.agentKind}
                  {...(currentAgent?.icon ? { icon: currentAgent.icon } : {})}
                  fallbackLabel={props.agentLabel}
                  className="size-3.5 shrink-0"
                />
              )}
              <span className="truncate">{currentSwitchLabel}</span>
              <ChevronDown className="size-3 shrink-0 text-muted" aria-hidden="true" />
            </Button>
          </Popover.Trigger>
          <Popover.Content placement="bottom start" maxHeight={420} className="w-64 p-0">
            <Popover.Dialog
              aria-label={t`Switch agent`}
              className="flex max-h-[inherit] flex-col overflow-hidden !p-0"
            >
              <div className="flex shrink-0 items-center gap-2 border-b border-[var(--hairline)] px-3 py-2">
                <Search className="size-3.5 shrink-0 text-muted" />
                <input
                  ref={searchInputRef}
                  aria-label={t`Filter agents`}
                  className="poracode-borderless-field flex-1 bg-transparent text-xs text-foreground placeholder:text-muted outline-none"
                  placeholder={t`Switch agent…`}
                  value={query}
                  onChange={(event) => {
                    setQuery(event.target.value);
                    setHighlightedIndex(-1);
                  }}
                  onKeyDown={(event) => {
                    if (event.key === "ArrowDown") {
                      event.preventDefault();
                      if (allOptions.length > 0) {
                        setHighlightedIndex((prev) =>
                          prev < 0 || prev >= allOptions.length - 1 ? 0 : prev + 1,
                        );
                      }
                    } else if (event.key === "ArrowUp") {
                      event.preventDefault();
                      if (allOptions.length > 0) {
                        setHighlightedIndex((prev) =>
                          prev <= 0 ? allOptions.length - 1 : prev - 1,
                        );
                      }
                    } else if (event.key === "Enter" && allOptions.length > 0) {
                      const target =
                        activeHighlight >= 0
                          ? allOptions[activeHighlight]
                          : allOptions.length === 1
                            ? allOptions[0]
                            : undefined;
                      if (target) {
                        event.preventDefault();
                        selectAgent(target.kind);
                      }
                    } else if (event.key === "Escape") {
                      event.stopPropagation();
                      setHighlightedIndex(-1);
                      if (query) {
                        setQuery("");
                      } else {
                        setIsOpen(false);
                      }
                    }
                  }}
                />
              </div>

              {allOptions.length === 0 ? (
                <div className="px-3 py-4 text-center text-xs text-muted">
                  <Trans>No matching agents.</Trans>
                </div>
              ) : (
                <div className="no-scrollbar min-h-0 flex-1 overflow-y-auto py-1">
                  {activeOptions.map((agent, index) => (
                    <SwitcherOptionRow
                      key={agent.kind}
                      ref={(element) => {
                        optionRefs.current[index] = element;
                      }}
                      agent={agent}
                      displayLabel={agent.label}
                      isSelected={agent.kind === props.agentKind}
                      isHighlighted={activeHighlight === index}
                      needsAttention={attentionKinds.has(agent.kind)}
                      onHighlight={() => setHighlightedIndex(index)}
                      onSelect={() => selectAgent(agent.kind)}
                    />
                  ))}
                  {disabledOptions.length > 0 ? (
                    <div className="mt-1 border-t border-[var(--hairline-soft)] pt-1">
                      <p className="px-3 py-1 text-[10px] font-semibold uppercase tracking-wider text-muted/70">
                        <Trans>Disabled</Trans>
                      </p>
                      {disabledOptions.map((agent, disabledIndex) => {
                        const optionIndex = activeOptions.length + disabledIndex;
                        return (
                          <SwitcherOptionRow
                            key={agent.kind}
                            ref={(element) => {
                              optionRefs.current[optionIndex] = element;
                            }}
                            agent={agent}
                            displayLabel={agent.label}
                            isSelected={agent.kind === props.agentKind}
                            isHighlighted={activeHighlight === optionIndex}
                            needsAttention={false}
                            disabled
                            onHighlight={() => setHighlightedIndex(optionIndex)}
                            onSelect={() => selectAgent(agent.kind)}
                          />
                        );
                      })}
                    </div>
                  ) : null}
                </div>
              )}
            </Popover.Dialog>
          </Popover.Content>
        </Popover>
      ) : (
        <span className="inline-flex min-w-0 items-center gap-1.5 px-1 text-xs font-medium text-foreground">
          <ProviderIcon
            kind={props.agentKind}
            {...(currentAgent?.icon ? { icon: currentAgent.icon } : {})}
            fallbackLabel={props.agentLabel}
            className="size-3.5 shrink-0"
          />
          <span className="truncate">{currentSwitchLabel}</span>
        </span>
      )}
    </nav>
  );
}
