import { ReactNode, useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ArrowUp, FileUp, MoreHorizontal, Play, SlidersHorizontal, Square, X } from "lucide-react";
import { ToggleButton, Tooltip } from "@heroui/react";
import type { MessageDescriptor } from "@lingui/core";
import { Trans, useLingui } from "@lingui/react/macro";
import { Button } from "@/renderer/components/common/Button";
import { ComposerProbeContext } from "@/renderer/components/composer/composerProbe";
import type { ButtonProps } from "@/renderer/components/common/Button";
import {
  EffortContextMenu,
  type EffortWorkflowsToggle,
} from "@/renderer/components/common/EffortContextMenu/EffortContextMenu";
import { ModelFamilyMenu } from "@/renderer/components/common/ProviderModelMenu/ModelFamilyMenu";
import {
  modelFamilyMenuSummary,
  type ModelFamilyMenuSelection,
} from "@/renderer/components/common/ProviderModelMenu/ModelConfigurationPanel.types";
import { OptionMenu, type OptionMenuOption } from "@/renderer/components/common/OptionMenu";
import { ResponsiveMenuSurface } from "@/renderer/components/common/ResponsiveMenuSurface";
import { PixelLoader } from "@/renderer/components/common/PixelLoader";
import {
  ProviderModelMenu,
  type ProviderModelCrewSection,
  type ProviderModelMenuProvider,
  type ProviderModelSelection,
} from "@/renderer/components/common/ProviderModelMenu/ProviderModelMenu";
import { TextArea } from "@/renderer/components/common/TextArea";
import { EffortIcon } from "@/renderer/components/providers/EffortIcon";
import { PermissionIcon } from "@/renderer/components/providers/PermissionIcon";
import { isPlanModeControl } from "@/renderer/components/providers/composerControlBuilders";
import { isCompactClientSurface, readBridge } from "@/renderer/bridge";
import type { LabeledOption, ThreadPresentationMode } from "@/shared/contracts";
import { modelFamilyMemberDisplay } from "@/renderer/components/common/ProviderModelMenu/parts/modelFamilyDisplay";
import { CrewRosterMenu } from "@/renderer/components/crew/CrewRosterMenu";
import type { CrewRosterModel } from "@/renderer/components/crew/crewComposerModel";
import { scheduleDetachedTransitionCleanup } from "@/renderer/utils/detachedTransitionCleanup";

export type { OptionMenuOption } from "@/renderer/components/common/OptionMenu";

/** Semantic icon kinds resolved automatically by the composer. */
export type ComposerIconKind = "effort" | "fast" | "mode" | "permission";

const COLLAPSE_LEVELS = [0, 1, 2, 3, 4, 5] as const;
const DEFAULT_LABEL_COLLAPSE_LEVEL = 1;
const COMPOSER_FILE_DRAG_TYPE = "application/poracode-composer-file";

export type ComposerControl =
  | {
      kind?: "menu";
      value: string;
      options: readonly OptionMenuOption[];
      onChange?: (value: string) => void;
      icon?: ReactNode;
      iconKind?: ComposerIconKind;
      iconOnly?: boolean;
      placeholder?: string;
      isDisabled?: boolean;
      hideLabelOnWrap?: boolean;
      tier?: number | undefined;
    }
  | {
      kind: "toggle";
      /**
       * Stable English identity used for control logic (shortcuts, tier
       * defaults, tests compare against `"Plan"` / `"Work"` / `"Fast"` /
       * `"Supervised"`). Never localize this — set `displayLabel` instead.
       */
      label: string;
      /** Localized label shown to the user; falls back to `label` when absent. */
      displayLabel?: MessageDescriptor;
      /** Optional concise hover tooltip (e.g. posture hint for Auto vs Trusted). */
      tooltip?: MessageDescriptor;
      icon?: ReactNode;
      iconKind?: ComposerIconKind;
      isSelected: boolean;
      onChange?: (isSelected: boolean) => void;
      isDisabled?: boolean;
      /**
       * When set, the toggle is rendered dimmed and non-interactive with this
       * message as its tooltip (e.g. a Fast toggle the account can't use). Kept
       * hoverable rather than natively `disabled` so the tooltip still shows.
       */
      disabledReason?: string;
      iconOnly?: boolean;
      fillIconOnSelect?: boolean;
      isCurrentState?: boolean;
      hideLabelOnWrap?: boolean;
      tier?: number | undefined;
      className?: string;
    }
  | {
      kind: "static";
      value: string;
      icon?: ReactNode;
      iconOnly?: boolean;
      hideLabelOnWrap?: boolean;
      tier?: number | undefined;
    }
  | {
      kind: "provider-model";
      providers: ProviderModelMenuProvider[];
      currentAgentKind: string;
      currentRuntimeVariant?: string;
      currentModel: string;
      crewSection?: ProviderModelCrewSection;
      lockedAgentKind?: string;
      machineKey?: string;
      presentationMode?: ThreadPresentationMode;
      isDisabled?: boolean;
      hideLabelOnWrap?: boolean;
      openSignal?: number;
      onChange: (next: ProviderModelSelection) => void;
      tier?: number | undefined;
    }
  | {
      kind: "effort-context";
      efforts: readonly LabeledOption[];
      effortValue?: string;
      onEffortChange?: (value: string) => void;
      contextSizes: readonly LabeledOption[];
      contextValue?: string;
      onContextChange?: (value: string) => void;
      /** Confirm before `onContextChange`: the change reloads a started session. */
      confirmContextChange?: boolean;
      contextSizeReloadStopsSubagents?: boolean;
      thinkingSupported?: boolean;
      thinkingValue?: boolean;
      onThinkingChange?: (value: boolean) => void;
      workflows?: EffortWorkflowsToggle;
      familySelection?: ModelFamilyMenuSelection;
      icon?: ReactNode;
      isDisabled?: boolean;
      hideLabelOnWrap?: boolean;
      openSignal?: number;
      tier?: number | undefined;
    }
  | {
      kind: "crew";
      model: CrewRosterModel;
      openSignal?: number;
      isDisabled?: boolean;
      hideLabelOnWrap?: boolean;
      tier?: number | undefined;
    };

export function resolveComposerControlIcon(control: ComposerControl): ReactNode | undefined {
  if (control.kind === "static") return control.icon;
  if (control.kind === "crew") return <SlidersHorizontal className="size-4" />;
  if (control.kind === "provider-model" || control.kind === "effort-context") {
    return undefined;
  }
  if (control.icon) return control.icon;
  const iconKind = control.iconKind;
  if (!iconKind) return undefined;

  if (iconKind === "effort" && control.kind !== "toggle") {
    const ids = control.options.map((o) => (typeof o === "string" ? o : o.id));
    return <EffortIcon className="size-4 text-foreground" effort={control.value} efforts={ids} />;
  }

  if (iconKind === "permission") {
    // The `poracode-composer-permission-icon` marker is a provider-agnostic
    // hook (keyed off the generic `iconKind`, never a provider name) that the
    // mobile compact composer uses to surface the permission chip as an icon.
    if (control.kind === "toggle") {
      return (
        <PermissionIcon
          className="size-4 text-foreground poracode-composer-permission-icon"
          index={control.isSelected ? 1 : 0}
          count={2}
        />
      );
    }
    const ids = control.options.map((o) => (typeof o === "string" ? o : o.id));
    const idx = ids.indexOf(control.value);
    return (
      <PermissionIcon
        className="size-4 text-foreground poracode-composer-permission-icon"
        index={idx < 0 ? 0 : idx}
        count={ids.length}
      />
    );
  }

  return undefined;
}

function shouldHideControlLabel(
  control: ComposerControl,
  targetWrapLevel: number,
  forceShowLabels: boolean,
): boolean {
  if (forceShowLabels) return false;
  const collapseTier = getControlCollapseTier(control);
  if (collapseTier === undefined) return false;
  return targetWrapLevel >= collapseTier;
}

function getControlCollapseTier(control: ComposerControl): number | undefined {
  if (!control.hideLabelOnWrap && control.tier === undefined) return undefined;
  return control.tier ?? DEFAULT_LABEL_COLLAPSE_LEVEL;
}

export function shouldMoveComposerControlToMobileOverflow(control: ComposerControl): boolean {
  return (
    (control.kind === undefined || control.kind === "toggle" || control.kind === "menu") &&
    control.iconKind === "permission"
  );
}

function getOptionLabel(option: OptionMenuOption): string {
  return typeof option === "string" ? option : option.label;
}

function resolveControlProbeLabel(
  control: ComposerControl,
  thinkingLabel: string,
  translate: (descriptor: MessageDescriptor) => string,
): string {
  if (control.kind === "provider-model") {
    // The probe must measure what the trigger displays: with an active crew
    // the trigger shows the crew name, not the lead model label.
    if (control.crewSection?.current?.name) return control.crewSection.current.name;
    const provider =
      control.providers.find(
        (candidate) =>
          candidate.kind === control.currentAgentKind &&
          (!control.currentRuntimeVariant ||
            candidate.runtimeVariant === control.currentRuntimeVariant) &&
          (control.presentationMode === undefined ||
            candidate.presentationMode === control.presentationMode),
      ) ??
      control.providers.find((candidate) => candidate.kind === control.currentAgentKind) ??
      control.providers[0];
    return (
      modelFamilyMemberDisplay(provider?.capabilities, control.currentModel)?.familyLabel ??
      provider?.capabilities.models.find((model) => model.id === control.currentModel)?.label ??
      control.currentModel
    );
  }

  if (control.kind === "effort-context") {
    if (control.familySelection) return modelFamilyMenuSummary(control.familySelection);
    const effortLabel =
      control.efforts.find((option) => option.id === control.effortValue)?.label ??
      control.effortValue ??
      "";
    const contextLabel =
      control.contextSizes.find((option) => option.id === control.contextValue)?.label ??
      control.contextValue ??
      "";
    return (
      [effortLabel, contextLabel].filter((part) => part.length > 0).join(" · ") || thinkingLabel
    );
  }

  if (control.kind === "crew") return control.model.summary;
  if (control.kind === "toggle") {
    // Measure what the toggle draws: its localized label when it has one.
    return control.displayLabel ? translate(control.displayLabel) : control.label;
  }
  if (control.kind === "static") return control.value;
  const selectedOption = control.options.find(
    (option) => (typeof option === "string" ? option : option.id) === control.value,
  );
  return selectedOption ? getOptionLabel(selectedOption) : control.value;
}

function hasProbeIcon(control: ComposerControl): boolean {
  if (
    control.kind === "provider-model" ||
    control.kind === "effort-context" ||
    control.kind === "crew"
  ) {
    return true;
  }
  if (control.kind === "static") return Boolean(control.icon);
  return Boolean(control.icon || control.iconKind);
}

// `fillHeight` classes. The card stretches to its parent's height, the input
// takes the height the toolbar leaves and scrolls inside it when long, and the
// toolbar stays at the card's bottom. The input anchor's own max-height (the
// compact one-line cap) is lifted, and the two editors it can host are stretched:
// the plain textarea, or a custom input such as MentionInput (a wrapper around a
// relatively positioned root around the `.poracode-mention-input` editor).
const FILL_HEIGHT_ROOT_CLASS = "flex h-full min-h-0 flex-1 flex-col";
const FILL_HEIGHT_SHELL_CLASS = "flex min-h-0 flex-1 flex-col";
const FILL_HEIGHT_EDITOR_HOST_CLASS = [
  "flex min-h-0 flex-1 flex-col overflow-y-auto !max-h-none",
  "[&>textarea]:flex-1",
  "[&>.poracode-composer-custom-input]:flex [&>.poracode-composer-custom-input]:flex-1",
  "[&>.poracode-composer-custom-input]:flex-col",
  "[&>.poracode-composer-custom-input>*]:flex [&>.poracode-composer-custom-input>*]:flex-1",
  "[&>.poracode-composer-custom-input>*]:flex-col",
  "[&_.poracode-mention-input]:flex-1 [&_.poracode-mention-input]:!max-h-none",
].join(" ");

export function ThreadComposer(props: {
  autoFocus?: boolean;
  compact?: boolean;
  /**
   * Stretch the composer card to the height its parent gives it: the input
   * grows to fill the card and scrolls inside it when long, and the toolbar
   * stays at the card's bottom. The parent must be a flex column with a bounded
   * height (`min-h-0 flex-1`), or give the composer a height. Off by default.
   */
  fillHeight?: boolean;
  variant?: "draft" | "active";
  prompt: string;
  placeholder: string;
  fixedContent?: ReactNode;
  inputContent?: ReactNode;
  attachmentBar?: ReactNode;
  promptDisabled?: boolean;
  hideSubmitButton?: boolean;
  submitLabel: string;
  submitContent?: ReactNode;
  /** A caller-selected primary control, e.g. live voice on an empty composer. */
  submitControl?: ReactNode;
  /** Takes the empty composer's send slot to pick a cut-off turn back up. */
  resume?: { label: string; onPress: () => void } | undefined;
  submitVariant?: ButtonProps["variant"];
  submitDisabled: boolean;
  submitPending?: boolean;
  stopPending?: boolean;
  preserveDisabledControlStyle?: boolean;
  onPromptChange: (value: string) => void;
  onSubmit: () => void;
  onAttachFiles?: (paths: string[]) => void;
  /**
   * Receives OS files dropped on the composer when the owning host cannot read
   * this machine's paths. Takes precedence over `onAttachFiles` for OS drops;
   * project-tree drags still go to `onAttachFiles`.
   */
  onImportFiles?: (files: File[]) => void;
  attachmentDropScope?: "composer" | "panel";
  onStop?: (() => void) | undefined;
  controls: ComposerControl[];
  leadingControls?: ReactNode | ((wrapLevel: number) => ReactNode);
  /**
   * Compact dock only: the action leading the collapsed pill. Rendered beside
   * the shell so it can sit outside the collapsed-input tap overlay; the mobile
   * styles hide it whenever the composer is expanded.
   */
  collapsedLeadingAction?: ReactNode;
  afterControls?: ReactNode | ((wrapLevel: number) => ReactNode);
  toolbarLayoutKey?: string;
  /** Render only the composer toolbar (no prompt shell). Used by utility settings surfaces. */
  toolbarOnly?: boolean;
}) {
  const {
    autoFocus = false,
    compact = false,
    fillHeight = false,
    variant = "active",
    prompt,
    placeholder,
    fixedContent,
    inputContent,
    attachmentBar,
    promptDisabled = false,
    hideSubmitButton = false,
    submitLabel,
    submitContent,
    submitControl,
    resume,
    submitVariant,
    submitDisabled,
    submitPending = false,
    stopPending = false,
    preserveDisabledControlStyle = false,
    onPromptChange,
    onSubmit,
    onAttachFiles,
    onImportFiles,
    attachmentDropScope = "composer",
    onStop,
    controls,
    leadingControls,
    collapsedLeadingAction,
    afterControls,
    toolbarLayoutKey,
    toolbarOnly = false,
  } = props;
  const { t } = useLingui();

  const [attachmentDropTarget, setAttachmentDropTarget] = useState<HTMLElement | null>(null);
  const [mobileOverflowOpen, setMobileOverflowOpen] = useState(false);
  const controlsRef = useRef<HTMLDivElement>(null);
  const toolbarRef = useRef<HTMLDivElement>(null);
  const probeContainerRef = useRef<HTMLDivElement>(null);
  const editorHostRef = useRef<HTMLDivElement>(null);
  const shellRef = useRef<HTMLDivElement>(null);

  useEffect(
    () => () => {
      scheduleDetachedTransitionCleanup();
    },
    [],
  );
  const mobileComposer = compact && isCompactClientSurface();
  const mobileOverflowCandidates = mobileComposer
    ? controls
        .map((control, index) => ({ control, index }))
        .filter(({ control }) => shouldMoveComposerControlToMobileOverflow(control))
    : [];
  // Only fold controls into the overflow sheet when 2+ controls collapse into
  // one trigger; replacing a single icon button with "..." saves no space.
  const mobileOverflowControls =
    mobileOverflowCandidates.length > 1 ? mobileOverflowCandidates : [];
  const hasMobileOverflow = mobileOverflowControls.length > 0;
  const probeContentCacheRef = useRef<{ key: string; content: ReactNode } | undefined>(undefined);
  const derivedToolbarLayoutKey = controls
    .map((control) => {
      if (control.kind === "provider-model") {
        const providersKey = control.providers
          .map(
            (provider) =>
              `${provider.modelPickerKey ?? provider.kind}:${provider.capabilities.models.map((model) => `${model.id}:${model.label}`).join(",")}`,
          )
          .join(";");
        return `provider-model:${control.currentAgentKind}:${control.currentModel}:${control.presentationMode ?? ""}:${control.currentRuntimeVariant ?? ""}:${control.hideLabelOnWrap ? "hide" : "show"}:${providersKey}:${control.crewSection?.current?.name ?? ""}`;
      }
      if (control.kind === "effort-context") {
        return `effort-context:${control.effortValue ?? ""}:${control.contextValue ?? ""}:${control.thinkingValue ?? ""}:${control.familySelection ? modelFamilyMenuSummary(control.familySelection) : ""}:${control.hideLabelOnWrap ? "hide" : "show"}`;
      }
      if (control.kind === "crew") {
        return `crew:${control.model.summary}:${control.model.binding.policy}:${control.model.binding.roles.length}:${control.hideLabelOnWrap ? "hide" : "show"}`;
      }
      if (control.kind === "toggle") {
        return `toggle:${control.label}:${control.isSelected}:${control.iconOnly ? "icon" : "label"}:${control.hideLabelOnWrap ? "hide" : "show"}`;
      }
      if (control.kind === "static") {
        return `static:${control.value}:${control.iconOnly ? "icon" : "label"}`;
      }
      return `menu:${control.value}:${control.iconOnly ? "icon" : "label"}:${control.hideLabelOnWrap ? "hide" : "show"}`;
    })
    .join("|");
  const effectiveToolbarLayoutKey = `${derivedToolbarLayoutKey}::leading=${
    leadingControls ? "1" : "0"
  }::after=${afterControls ? "1" : "0"}::submit=${hideSubmitButton ? "0" : "1"}${
    toolbarLayoutKey ? `::extra=${toolbarLayoutKey}` : ""
  }`;

  const returnFocusFrameRef = useRef<number | null>(null);

  const cancelPendingFocusReturn = () => {
    if (returnFocusFrameRef.current !== null) {
      cancelAnimationFrame(returnFocusFrameRef.current);
      returnFocusFrameRef.current = null;
    }
  };

  useEffect(
    () => () => {
      if (returnFocusFrameRef.current !== null) {
        cancelAnimationFrame(returnFocusFrameRef.current);
        returnFocusFrameRef.current = null;
      }
    },
    [],
  );

  const returnFocusToInput = () => {
    // In compact layout refocusing the composer after closing a menu/drawer would
    // pop the on-screen keyboard back up over the chat — a jarring side effect
    // of tapping a toolbar control. Leave focus where the user left it there.
    if (isCompactClientSurface()) return;
    cancelPendingFocusReturn();
    const el = editorHostRef.current?.querySelector<HTMLElement>(
      'textarea, [contenteditable="true"], input:not([type="hidden"])',
    );
    if (!el) return;
    // rAF lets MenuTrigger's own focus-return run first, then we override it.
    returnFocusFrameRef.current = requestAnimationFrame(() => {
      returnFocusFrameRef.current = null;
      if (!el.isConnected) return;
      // Never yank focus out of an overlay (popover/dialog/menu/listbox) that
      // opened before this frame ran; React Aria's `shouldCloseOnBlur` would
      // immediately dismiss it. Allow focus return when the overlay encloses `el`.
      const active = document.activeElement;
      const activeOverlay =
        active instanceof HTMLElement
          ? active.closest(
              '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], [data-slot="popover-dialog"], [data-slot="popover-content"]',
            )
          : null;
      if (activeOverlay && !activeOverlay.contains(el)) return;
      el.focus();
    });
  };

  const handleToolbarMenuOpenChange = (open: boolean) => {
    if (open) {
      cancelPendingFocusReturn();
    } else {
      returnFocusToInput();
    }
  };

  // Use a ref to track the current wrapping level to avoid unnecessary state updates
  const wrapLevelRef = useRef(0);
  const lastCollapseWidthRef = useRef<number | undefined>(undefined);
  const lastToolbarWidthRef = useRef<number | undefined>(undefined);
  const isToolbarWidthDecreasingRef = useRef(false);

  const applyWrapLevel = (level: number) => {
    wrapLevelRef.current = level;
    toolbarRef.current?.setAttribute("data-wrap-level", String(level));
    controlsRef.current?.classList.toggle("is-wrapping", level > 0);
  };

  // Stable check function to find the best wrapLevel (0-5)
  // Each wrap level corresponds to a tier of controls collapsing.
  const checkWrap = () => {
    if (!probeContainerRef.current) return;
    const probes = probeContainerRef.current.children;
    if (probes.length === 0) return;

    const currentLevel = wrapLevelRef.current;
    let availableWidth = 0;

    // Find the first wrap level that fits on one row.
    // We check from level 0 (all expanded) up to 5 (all collapsed).
    let bestLevel = 5;
    for (let level = 0; level <= 5; level++) {
      const probeToolbar = probes[level] as HTMLElement;
      const wrappingContainer = probeToolbar?.querySelector(".probe-wrap-container") as HTMLElement;
      if (!wrappingContainer) continue;

      availableWidth ||= wrappingContainer.clientWidth;
      if (wrappingContainer.scrollWidth <= wrappingContainer.clientWidth) {
        bestLevel = level;
        break;
      }
    }

    const toolbarWidth = toolbarRef.current?.clientWidth || availableWidth;
    const previousToolbarWidth = lastToolbarWidthRef.current;
    if (toolbarWidth > 0) {
      if (previousToolbarWidth !== undefined) {
        if (toolbarWidth < previousToolbarWidth) {
          isToolbarWidthDecreasingRef.current = true;
        } else if (toolbarWidth > previousToolbarWidth) {
          isToolbarWidthDecreasingRef.current = false;
        }
      }
      lastToolbarWidthRef.current = toolbarWidth;
    }
    toolbarRef.current?.toggleAttribute(
      "data-width-decreasing",
      isToolbarWidthDecreasingRef.current,
    );

    if (bestLevel !== currentLevel) {
      const isExpanding = bestLevel < currentLevel;
      if (
        isExpanding &&
        (isToolbarWidthDecreasingRef.current ||
          (lastCollapseWidthRef.current !== undefined &&
            toolbarWidth <= lastCollapseWidthRef.current))
      ) {
        return;
      }
      lastCollapseWidthRef.current = bestLevel > currentLevel ? toolbarWidth : undefined;
      applyWrapLevel(bestLevel);
    }
  };

  useEffect(() => {
    const observer = new ResizeObserver(() => {
      checkWrap();
    });
    if (controlsRef.current) observer.observe(controlsRef.current);
    return () => observer.disconnect();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- observer lifetime is fixed; resize callback reads current DOM
  }, []);

  // useLayoutEffect ensures this happens before paint to avoid flicker.
  useLayoutEffect(() => {
    checkWrap();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- wrap measurement is keyed by layout-affecting values only
  }, [effectiveToolbarLayoutKey]);

  const editorClassName = compact
    ? "poracode-composer-editor poracode-composer-editor--compact"
    : "poracode-composer-editor";
  const customInputClassName = compact
    ? "poracode-composer-custom-input poracode-composer-custom-input--compact"
    : "poracode-composer-custom-input";
  const toolbarClassName = compact
    ? "poracode-composer-toolbar poracode-composer-toolbar--compact relative flex items-end justify-between gap-3"
    : "poracode-composer-toolbar relative flex items-end justify-between gap-3";
  const shellClassName = [
    "poracode-composer-shell content-surface",
    variant === "draft" && "poracode-composer-shell--draft",
    variant !== "draft" &&
      preserveDisabledControlStyle &&
      "poracode-composer-shell--preserve-disabled-controls",
    "overflow-hidden",
    fillHeight && FILL_HEIGHT_SHELL_CLASS,
  ]
    .filter(Boolean)
    .join(" ");

  const renderControlItem = (
    control: ComposerControl,
    index: number,
    targetWrapLevel: number,
    forceShowLabels: boolean,
  ) => {
    if (isPlanModeControl(control) && !control.isSelected) return null;
    const collapseTier = getControlCollapseTier(control);
    const hideOnWrap = collapseTier !== undefined;
    const shouldHideLabel = shouldHideControlLabel(control, targetWrapLevel, forceShowLabels);
    if (control.kind === "provider-model") {
      return (
        <ProviderModelMenu
          key={`provider-model-${index}`}
          providers={control.providers}
          currentAgentKind={control.currentAgentKind}
          {...(control.currentRuntimeVariant
            ? { currentRuntimeVariant: control.currentRuntimeVariant }
            : {})}
          currentModel={control.currentModel}
          {...(control.crewSection ? { crewSection: control.crewSection } : {})}
          showFamilySelectionSummary={false}
          {...(control.lockedAgentKind ? { lockedAgentKind: control.lockedAgentKind } : {})}
          {...(control.machineKey ? { machineKey: control.machineKey } : {})}
          {...(control.presentationMode ? { presentationMode: control.presentationMode } : {})}
          {...(control.isDisabled !== undefined ? { isDisabled: control.isDisabled } : {})}
          {...(control.openSignal !== undefined ? { openSignal: control.openSignal } : {})}
          {...(hideOnWrap || shouldHideLabel
            ? {
                hideLabelOnWrap: true,
                forceHideLabel: shouldHideLabel,
                ...(collapseTier !== undefined ? { collapseTier } : {}),
              }
            : {})}
          onChange={control.onChange}
          onOpenChange={handleToolbarMenuOpenChange}
          onEscapeDismiss={cancelPendingFocusReturn}
        />
      );
    }

    if (control.kind === "crew") {
      return (
        <CrewRosterMenu
          key={`crew-${index}`}
          model={control.model}
          isDisabled={control.isDisabled ?? control.model.isDisabled}
          {...(control.openSignal !== undefined ? { openSignal: control.openSignal } : {})}
          hideLabelOnWrap={hideOnWrap || shouldHideLabel}
          forceHideLabel={shouldHideLabel}
          {...(collapseTier !== undefined ? { collapseTier } : {})}
          onOpenChange={handleToolbarMenuOpenChange}
          onEscapeDismiss={cancelPendingFocusReturn}
        />
      );
    }

    if (control.kind === "effort-context") {
      if (control.familySelection) {
        return (
          <ModelFamilyMenu
            key={`effort-context-${index}`}
            {...control}
            familySelection={control.familySelection}
            hideLabelOnWrap={hideOnWrap || shouldHideLabel}
            forceHideLabel={shouldHideLabel}
            {...(collapseTier !== undefined ? { collapseTier } : {})}
            onOpenChange={handleToolbarMenuOpenChange}
            onEscapeDismiss={cancelPendingFocusReturn}
          />
        );
      }
      return (
        <EffortContextMenu
          key={`effort-context-${index}`}
          efforts={control.efforts}
          {...(control.effortValue !== undefined ? { effortValue: control.effortValue } : {})}
          {...(control.onEffortChange ? { onEffortChange: control.onEffortChange } : {})}
          contextSizes={control.contextSizes}
          {...(control.contextValue !== undefined ? { contextValue: control.contextValue } : {})}
          {...(control.onContextChange ? { onContextChange: control.onContextChange } : {})}
          {...(control.confirmContextChange ? { confirmContextChange: true } : {})}
          {...(control.contextSizeReloadStopsSubagents
            ? { contextSizeReloadStopsSubagents: true }
            : {})}
          {...(control.thinkingSupported !== undefined
            ? { thinkingSupported: control.thinkingSupported }
            : {})}
          {...(control.thinkingValue !== undefined ? { thinkingValue: control.thinkingValue } : {})}
          {...(control.onThinkingChange ? { onThinkingChange: control.onThinkingChange } : {})}
          {...(control.workflows ? { workflows: control.workflows } : {})}
          {...(control.icon ? { icon: control.icon } : {})}
          {...(control.isDisabled !== undefined ? { isDisabled: control.isDisabled } : {})}
          {...(control.openSignal !== undefined ? { openSignal: control.openSignal } : {})}
          {...(hideOnWrap || shouldHideLabel
            ? {
                hideLabelOnWrap: true,
                forceHideLabel: shouldHideLabel,
                ...(collapseTier !== undefined ? { collapseTier } : {}),
              }
            : {})}
          onOpenChange={handleToolbarMenuOpenChange}
          onEscapeDismiss={cancelPendingFocusReturn}
        />
      );
    }

    if (control.kind === "static") {
      const hideLabel = control.iconOnly || shouldHideLabel;
      const labelClassName = hideOnWrap
        ? `poracode-composer-label-hideable truncate${hideLabel ? " is-hidden" : ""}`
        : "truncate";
      const content = (
        <div key={`${control.value}-${index}`} className="poracode-composer-static min-w-0 px-2.5">
          {control.icon}
          {!control.iconOnly && (
            <span data-collapse-tier={collapseTier} className={labelClassName}>
              {control.value}
            </span>
          )}
        </div>
      );

      if (control.iconOnly || hideOnWrap || (hideLabel && targetWrapLevel > 0)) {
        return (
          <Tooltip key={`static-tooltip-${index}`}>
            {content}
            <Tooltip.Content placement="top">{control.value}</Tooltip.Content>
          </Tooltip>
        );
      }

      return content;
    }

    if (control.kind === "toggle") {
      const hideLabel = control.iconOnly || shouldHideLabel;
      const labelClassName = hideOnWrap
        ? `poracode-composer-label-hideable${hideLabel ? " is-hidden" : ""}`
        : undefined;
      // `label` is the stable English logic key; `displayLabel` (when present)
      // is the localized text actually shown to the user.
      const toggleLabel = control.displayLabel ? t(control.displayLabel) : control.label;
      if (isPlanModeControl(control)) {
        const removeLabel = t`Remove ${toggleLabel}`;
        const chip = (
          <Button
            key={`plan-${index}`}
            aria-label={removeLabel}
            className="poracode-composer-toggle poracode-composer-toggle--current min-w-0 px-2.5"
            isDisabled={control.isDisabled ?? false}
            size="sm"
            variant="ghost"
            onPress={() => {
              control.onChange?.(false);
              returnFocusToInput();
            }}
          >
            {resolveComposerControlIcon(control)}
            <span data-collapse-tier={collapseTier} className={labelClassName}>
              {toggleLabel}
            </span>
            <X className="size-3 shrink-0 text-muted" aria-hidden />
          </Button>
        );
        return hideOnWrap || hideLabel ? (
          <Tooltip key={`plan-tooltip-${index}`} delay={0}>
            {chip}
            <Tooltip.Content placement="top">{removeLabel}</Tooltip.Content>
          </Tooltip>
        ) : (
          chip
        );
      }
      // A `disabledReason` toggle stays hoverable (not natively `disabled`) so
      // its explanatory tooltip still fires; it's dimmed and click is a no-op.
      const gated = Boolean(control.disabledReason);
      const toggle = (
        <ToggleButton
          key={`toggle-${index}`}
          aria-label={toggleLabel}
          aria-disabled={gated}
          className={`poracode-composer-toggle ${
            control.fillIconOnSelect ? "poracode-composer-toggle--fill-icon-selected " : ""
          }${control.isCurrentState ? "poracode-composer-toggle--current " : ""}${
            control.iconOnly ? "min-w-9 px-2" : "min-w-0 px-2.5"
          }${gated ? " opacity-50 cursor-not-allowed" : ""}${
            control.className ? ` ${control.className}` : ""
          }`}
          isDisabled={gated ? false : (control.isDisabled ?? false)}
          isSelected={gated ? false : control.isSelected}
          size="sm"
          variant="ghost"
          onChange={gated ? () => undefined : (control.onChange ?? (() => undefined))}
        >
          {resolveComposerControlIcon(control)}
          {!control.iconOnly && (
            <span data-collapse-tier={collapseTier} className={labelClassName}>
              {toggleLabel}
            </span>
          )}
        </ToggleButton>
      );

      const toggleTooltip = control.tooltip ? t(control.tooltip) : undefined;
      const tooltipText = gated
        ? control.disabledReason
        : hideOnWrap || hideLabel
          ? toggleTooltip
            ? `${toggleLabel} — ${toggleTooltip}`
            : toggleLabel
          : toggleTooltip;
      if (tooltipText) {
        // Place the ToggleButton directly inside <Tooltip> (no <Tooltip.Trigger>
        // wrapper) so the tooltip attaches to the button itself. Wrapping a
        // focusable control in <Tooltip.Trigger> would add a redundant
        // `role="button"` host element, duplicating the toggle in the
        // accessibility tree. Mirrors the OptionMenu tooltip pattern.
        return (
          <Tooltip key={`toggle-tooltip-${index}`} delay={0}>
            {toggle}
            <Tooltip.Content placement="top">{tooltipText}</Tooltip.Content>
          </Tooltip>
        );
      }

      return toggle;
    }

    const resolvedIcon = resolveComposerControlIcon(control);
    const optionalProps = {
      ...(resolvedIcon ? { icon: resolvedIcon } : {}),
      ...(control.iconOnly ? { iconOnly: control.iconOnly } : {}),
      ...(control.placeholder ? { placeholder: control.placeholder } : {}),
      ...(control.isDisabled !== undefined ? { isDisabled: control.isDisabled } : {}),
      // No explicit tooltip: OptionMenu derives the collapsed tooltip from the
      // selected option's readable label (the localized placeholder when the
      // value is unset) — never the raw option id.
      ...(hideOnWrap || shouldHideLabel
        ? {
            hideLabelOnWrap: true,
            forceHideLabel: shouldHideLabel,
            ...(collapseTier !== undefined ? { collapseTier } : {}),
          }
        : {}),
    };

    return (
      <OptionMenu
        key={`${control.value}-${index}`}
        buttonVariant="ghost"
        className="poracode-composer-menu min-w-0 px-2.5"
        options={control.options}
        value={control.value}
        onChange={control.onChange ?? (() => undefined)}
        onOpenChange={handleToolbarMenuOpenChange}
        onEscapeDismiss={cancelPendingFocusReturn}
        {...optionalProps}
      />
    );
  };

  const renderControlsList = (targetWrapLevel: number, forceShowLabels = false) =>
    controls.map((control, index) => {
      const rendered = renderControlItem(control, index, targetWrapLevel, forceShowLabels);
      return hasMobileOverflow && shouldMoveComposerControlToMobileOverflow(control) ? (
        <div key={`mobile-overflow-source-${index}`} className="poracode-mobile-overflow-source">
          {rendered}
        </div>
      ) : (
        rendered
      );
    });

  const renderProbeControlItem = (
    control: ComposerControl,
    index: number,
    targetWrapLevel: number,
    forceShowLabels: boolean,
  ) => {
    if (isPlanModeControl(control) && !control.isSelected) return null;
    const hideLabel = shouldHideControlLabel(control, targetWrapLevel, forceShowLabels);
    const iconOnly = "iconOnly" in control && control.iconOnly === true;
    const isStatic = control.kind === "static";
    const isToggle = control.kind === "toggle";
    const probeClassName = isStatic
      ? "poracode-composer-static min-w-0 px-2.5"
      : isToggle
        ? `poracode-composer-toggle inline-flex min-w-0 items-center gap-[0.35rem] px-2.5 ${
            control.iconOnly ? "min-w-9 px-2" : ""
          }`
        : "poracode-composer-menu inline-flex min-w-0 items-center gap-[0.35rem] px-2.5";
    const label = resolveControlProbeLabel(control, t`Thinking`, t);

    return (
      <div key={`probe-control-${index}`} className={probeClassName}>
        {hasProbeIcon(control) ? <span className="size-4 shrink-0" /> : null}
        {!iconOnly && !hideLabel ? (
          <span className="truncate whitespace-nowrap">{label}</span>
        ) : null}
        {!isStatic && !isToggle && !iconOnly && !hideLabel ? (
          <span className="size-3.5 shrink-0" />
        ) : null}
        {isPlanModeControl(control) ? <span className="size-3 shrink-0" /> : null}
      </div>
    );
  };

  const renderProbeControlsList = (targetWrapLevel: number, forceShowLabels = false) => {
    const rendered = controls.flatMap((control, index) =>
      hasMobileOverflow &&
      targetWrapLevel >= 3 &&
      shouldMoveComposerControlToMobileOverflow(control)
        ? []
        : [renderProbeControlItem(control, index, targetWrapLevel, forceShowLabels)],
    );
    if (hasMobileOverflow && targetWrapLevel >= 3) {
      rendered.push(<div key="probe-mobile-overflow" className="size-8 shrink-0" />);
    }
    return rendered;
  };

  const probeContentCacheKey = `${effectiveToolbarLayoutKey}|compact=${compact}`;
  if (!probeContentCacheRef.current || probeContentCacheRef.current.key !== probeContentCacheKey) {
    // The hidden probe tree uses cheap geometry stubs for controls instead of
    // mounting full menu/popover trigger trees for every collapse level.
    probeContentCacheRef.current = {
      key: probeContentCacheKey,
      content: (
        <div
          ref={probeContainerRef}
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 opacity-0"
          style={{ visibility: "hidden", zIndex: -1 }}
        >
          <ComposerProbeContext value>
            {COLLAPSE_LEVELS.map((level) => (
              <div
                key={`probe-${level}`}
                data-wrap-level={level}
                className={toolbarClassName.replace("relative", "")}
                style={{ position: "absolute", inset: 0 }}
              >
                {leadingControls && (
                  <div className="flex shrink-0 items-end gap-1">
                    {typeof leadingControls === "function"
                      ? leadingControls(level)
                      : leadingControls}
                  </div>
                )}
                <div
                  className="probe-wrap-container flex min-w-0 flex-1 flex-nowrap items-center gap-1 overflow-hidden [&>*]:shrink-0"
                  style={{ height: "2.25rem" }}
                >
                  {renderProbeControlsList(level)}
                </div>
                <div className="flex shrink-0 items-end gap-1">
                  {typeof afterControls === "function" ? afterControls(level) : afterControls}
                  {!hideSubmitButton && <div className="size-8 shrink-0" />}
                </div>
              </div>
            ))}
          </ComposerProbeContext>
        </div>
      ),
    };
  }
  const probeContent = probeContentCacheRef.current.content;

  const renderControls = () => (
    <div className="relative min-w-0 flex-1">
      {/* Real controls: wrap collapse is applied through DOM attributes/classes.
         Fixed height + overflow-hidden prevents a visible two-row blink
         while labels collapse — wrapped items are clipped, not shown. */}
      <div
        ref={controlsRef}
        className={`flex min-w-0 flex-nowrap items-center gap-1 overflow-hidden [&>*]:shrink-0 ${
          wrapLevelRef.current > 0 ? "is-wrapping" : ""
        }`}
        style={{ height: "2.25rem" }}
      >
        {renderControlsList(0)}
        {mobileOverflowControls.length > 0 ? (
          <ResponsiveMenuSurface
            isOpen={mobileOverflowOpen}
            onOpenChange={setMobileOverflowOpen}
            label={t`Composer controls`}
            trigger={
              <Button
                isIconOnly
                aria-label={t`Composer controls`}
                size="sm"
                variant="ghost"
                className="poracode-mobile-overflow-trigger"
                onPress={() => setMobileOverflowOpen(true)}
              >
                <MoreHorizontal className="size-4" />
              </Button>
            }
          >
            <div className="m-sheet-list m-composer-overflow-list">
              {mobileOverflowControls.map(({ control, index }) => (
                <div
                  key={`mobile-overflow-control-${index}`}
                  className="m-composer-overflow-control"
                >
                  {renderControlItem(control, index, 0, true)}
                </div>
              ))}
            </div>
          </ResponsiveMenuSurface>
        ) : null}
      </div>
    </div>
  );

  const renderEditor = () =>
    inputContent ? (
      <div className={customInputClassName}>{inputContent}</div>
    ) : (
      <TextArea
        autoFocus={autoFocus} // eslint-disable-line jsx-a11y/no-autofocus -- desktop app, expected UX
        fullWidth
        className={editorClassName}
        disabled={promptDisabled}
        placeholder={placeholder}
        rows={1}
        value={prompt}
        variant="secondary"
        onChange={(event) => onPromptChange(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter" && !event.shiftKey) {
            event.preventDefault();
            onSubmit();
          }
        }}
      />
    );

  const renderSendButton = () => {
    if (hideSubmitButton) return null;

    // When the agent is running and input is empty, show stop button
    if (onStop && submitDisabled) {
      return (
        <Tooltip delay={0}>
          <Tooltip.Trigger data-composer-send="">
            <Button
              isIconOnly
              aria-label={t`Stop response`}
              className="poracode-composer-send"
              isDisabled={stopPending}
              isPending={stopPending}
              onPress={onStop}
              size="sm"
            >
              {({ isPending }) =>
                isPending ? <PixelLoader size="xs" /> : <Square className="size-3.5 fill-current" />
              }
            </Button>
          </Tooltip.Trigger>
          <Tooltip.Content>
            <Trans>Stop response</Trans>
          </Tooltip.Content>
        </Tooltip>
      );
    }
    if (resume) {
      return (
        <Tooltip delay={0}>
          <Tooltip.Trigger data-composer-send="">
            <Button
              isIconOnly
              aria-label={resume.label}
              className="poracode-composer-send"
              onPress={resume.onPress}
              size="sm"
            >
              <Play className="size-3.5 fill-current" />
            </Button>
          </Tooltip.Trigger>
          <Tooltip.Content>{resume.label}</Tooltip.Content>
        </Tooltip>
      );
    }
    if (submitControl) return submitControl;
    return (
      <Button
        isIconOnly={!submitContent}
        aria-label={submitLabel}
        className={submitContent ? "h-9 px-3" : "poracode-composer-send"}
        isDisabled={submitDisabled || promptDisabled}
        isPending={submitPending}
        onPress={onSubmit}
        size="sm"
        {...(submitVariant ? { variant: submitVariant } : {})}
      >
        {({ isPending }) =>
          isPending ? <PixelLoader size="xs" /> : (submitContent ?? <ArrowUp className="size-4" />)
        }
      </Button>
    );
  };

  const canAttachPaths = onAttachFiles !== undefined;
  const canImportFiles = onImportFiles !== undefined;
  const attachDroppedFiles = useEffectEvent((paths: string[]) => onAttachFiles?.(paths));
  const importDroppedFiles = useEffectEvent((files: File[]) => onImportFiles?.(files));

  useEffect(() => {
    const shell = shellRef.current;
    if (!shell || (!canAttachPaths && !canImportFiles) || toolbarOnly) return;
    const target =
      (attachmentDropScope === "panel"
        ? shell.closest<HTMLElement>("[data-poracode-attachment-drop-target]")
        : null) ?? shell;
    let dragDepth = 0;

    const hasAttachmentDragData = (dataTransfer: DataTransfer) =>
      Array.from(dataTransfer.types).some(
        (type) => type === "Files" || (canAttachPaths && type === COMPOSER_FILE_DRAG_TYPE),
      );
    const reset = () => {
      dragDepth = 0;
      setAttachmentDropTarget(null);
    };
    const handleDragEnter = (event: DragEvent) => {
      if (!event.dataTransfer || !hasAttachmentDragData(event.dataTransfer)) return;
      event.preventDefault();
      dragDepth += 1;
      event.dataTransfer.dropEffect = "copy";
      setAttachmentDropTarget(target);
    };
    const handleDragOver = (event: DragEvent) => {
      if (!event.dataTransfer || !hasAttachmentDragData(event.dataTransfer)) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = "copy";
    };
    const handleDragLeave = () => {
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0) reset();
    };
    const handleDrop = (event: DragEvent) => {
      if (!event.dataTransfer || !hasAttachmentDragData(event.dataTransfer)) return;
      event.preventDefault();
      reset();
      const projectFilePath = resolveProjectFileDropPath(event.dataTransfer);
      if (projectFilePath !== undefined) {
        if (projectFilePath) attachDroppedFiles([projectFilePath]);
        return;
      }
      const files = Array.from(event.dataTransfer.files);
      if (files.length === 0) return;
      if (canImportFiles) {
        importDroppedFiles(files);
        return;
      }
      const paths = readBridge().getDroppedFilePaths(files);
      if (paths.length > 0) attachDroppedFiles(paths);
    };

    target.addEventListener("dragenter", handleDragEnter);
    target.addEventListener("dragover", handleDragOver);
    target.addEventListener("dragleave", handleDragLeave);
    target.addEventListener("drop", handleDrop);
    window.addEventListener("dragend", reset);
    window.addEventListener("blur", reset);
    return () => {
      target.removeEventListener("dragenter", handleDragEnter);
      target.removeEventListener("dragover", handleDragOver);
      target.removeEventListener("dragleave", handleDragLeave);
      target.removeEventListener("drop", handleDrop);
      window.removeEventListener("dragend", reset);
      window.removeEventListener("blur", reset);
      reset();
    };
  }, [attachmentDropScope, canAttachPaths, canImportFiles, toolbarOnly]);

  /** `undefined` when the drop is not a project-tree drag; `""` when its payload is unusable. */
  function resolveProjectFileDropPath(dataTransfer: DataTransfer): string | undefined {
    const payload = dataTransfer.getData(COMPOSER_FILE_DRAG_TYPE);
    if (!payload) return undefined;
    try {
      const parsed = JSON.parse(payload) as { path?: unknown; type?: unknown };
      return typeof parsed.path === "string" && parsed.type === "file" ? parsed.path : "";
    } catch {
      return "";
    }
  }

  const toolbar = (
    <div ref={toolbarRef} className={toolbarClassName} data-wrap-level={wrapLevelRef.current}>
      {leadingControls && (
        <div className="flex shrink-0 items-end gap-1">
          {typeof leadingControls === "function" ? leadingControls(0) : leadingControls}
        </div>
      )}
      {renderControls()}
      <div className="poracode-composer-actions flex shrink-0 items-end gap-1">
        {typeof afterControls === "function" ? afterControls(0) : afterControls}
        {renderSendButton()}
      </div>
      {/* Probes: invisible, each represents a collapse level for the entire toolbar layout. */}
      {probeContent}
    </div>
  );

  if (toolbarOnly) {
    return toolbar;
  }

  return (
    <div
      data-poracode-composer=""
      {...(fillHeight ? { "data-fill-height": "", className: FILL_HEIGHT_ROOT_CLASS } : {})}
    >
      <div ref={shellRef} className={shellClassName}>
        {/* Inert unless a shell-level rule lights it: desktop draft focus, or
            the phone layout's expanded live composer. */}
        <div className="poracode-composer-border-glow" />
        {attachmentDropTarget
          ? createPortal(
              <div
                className={
                  attachmentDropScope === "panel"
                    ? "poracode-chat-drop-overlay"
                    : "poracode-composer-drop-overlay"
                }
              >
                <div
                  className={
                    attachmentDropScope === "panel" ? "poracode-chat-drop-prompt" : undefined
                  }
                >
                  {attachmentDropScope === "panel" ? <FileUp aria-hidden="true" /> : null}
                  <span>
                    <Trans>Drop here to attach</Trans>
                  </span>
                </div>
              </div>,
              attachmentDropTarget,
            )
          : null}
        {fixedContent}
        {attachmentBar}
        <div
          ref={editorHostRef}
          data-composer-input-anchor=""
          {...(fillHeight ? { className: FILL_HEIGHT_EDITOR_HOST_CLASS } : {})}
        >
          {renderEditor()}
        </div>
        {collapsedLeadingAction ? (
          <div className="poracode-composer-collapsed-add">{collapsedLeadingAction}</div>
        ) : null}
        {toolbar}
      </div>
    </div>
  );
}
