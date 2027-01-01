import { useState, type ReactNode } from "react";
import { useLingui } from "@lingui/react/macro";
import type { Selection } from "@heroui/react";
import { Description, Label, ListBox, ListLayout, Tooltip, Virtualizer } from "@heroui/react";
import { Check, ChevronDown } from "lucide-react";
import { Button, type ButtonProps } from "./Button";
import { ResponsiveMenuSurface, useResponsiveMenu } from "./ResponsiveMenuSurface";
import {
  LARGE_DROPDOWN_VIRTUALIZATION_THRESHOLD,
  MENU_DROPDOWN_ROW_HEIGHT,
  VIRTUALIZED_MENU_DROPDOWN_ITEM_CLASS,
} from "./dropdownVirtualization";

export interface OptionMenuItem {
  id: string;
  label: string;
  icon?: ReactNode;
  hint?: string;
  /** Longer description shown in a hover/focus tooltip on desktop and below the label in the mobile drawer. */
  description?: string | undefined;
}

export type OptionMenuOption = string | OptionMenuItem;

export interface OptionMenuProps {
  value: string;
  options: readonly OptionMenuOption[];
  onChange: (value: string) => void;
  icon?: ReactNode;
  placeholder?: string;
  isDisabled?: boolean;
  className?: string;
  buttonVariant?: ButtonProps["variant"];
  hideLabelOnWrap?: boolean;
  forceHideLabel?: boolean;
  collapseTier?: number;
  iconOnly?: boolean;
  tooltip?: string | undefined;
  onOpenChange?: (open: boolean) => void;
  onEscapeDismiss?: () => void;
}

function OptionMenuDescribedRow(props: {
  description: string;
  isFocusVisible: boolean;
  children: ReactNode;
}) {
  const { description, isFocusVisible, children } = props;
  const [isOpen, setIsOpen] = useState(isFocusVisible);
  const [prevFocusVisible, setPrevFocusVisible] = useState(isFocusVisible);

  // Keyboard navigation moves focus to the enclosing ListBox.Item rather than the
  // inner Tooltip.Trigger, so mirror focus-visible transitions onto Tooltip open state.
  if (prevFocusVisible !== isFocusVisible) {
    setPrevFocusVisible(isFocusVisible);
    setIsOpen(isFocusVisible);
  }

  return (
    <>
      <Tooltip delay={300} isOpen={isOpen} onOpenChange={setIsOpen}>
        <Tooltip.Trigger data-row-tooltip="" role="none" tabIndex={-1}>
          {children}
        </Tooltip.Trigger>
        {/* Keep the tooltip accessible inside modal menu popovers. */}
        <Tooltip.Content
          placement="right"
          offset={10}
          data-react-aria-top-layer=""
          className="pointer-events-none max-w-72 text-xs"
        >
          {description}
        </Tooltip.Content>
      </Tooltip>
      <Description className="sr-only">{description}</Description>
    </>
  );
}

export function OptionMenu(props: OptionMenuProps) {
  const { t } = useLingui();
  const {
    value,
    options,
    onChange,
    icon,
    placeholder,
    isDisabled = false,
    className,
    buttonVariant = "secondary",
    hideLabelOnWrap = false,
    forceHideLabel = false,
    collapseTier,
    iconOnly = false,
    tooltip,
    onOpenChange,
  } = props;
  const resolvedPlaceholder = placeholder ?? t`Select`;
  const [isOpen, setIsOpen] = useState(false);
  const { mobile } = useResponsiveMenu();
  const normalizedOptions: OptionMenuItem[] = options.map((option) =>
    typeof option === "string" ? { id: option, label: option } : option,
  );
  const currentValue =
    normalizedOptions.find((option) => option.id === value)?.label || value || resolvedPlaceholder;
  const effectiveTooltip = tooltip ?? (hideLabelOnWrap || iconOnly ? currentValue : undefined);
  const buttonProps = className ? { className } : {};

  const handleOpenChange = (open: boolean) => {
    setIsOpen(open);
    onOpenChange?.(open);
  };

  const button = (
    <Button
      aria-label={resolvedPlaceholder}
      isDisabled={isDisabled || normalizedOptions.length === 0}
      size="sm"
      variant={buttonVariant}
      {...buttonProps}
      // On mobile there is no HeroUI Popover.Trigger wiring the press, so open
      // the drawer directly from the trigger.
      {...(mobile ? { onPress: () => handleOpenChange(true) } : {})}
    >
      {icon}
      {!iconOnly && (
        <span
          data-collapse-tier={collapseTier}
          className={
            hideLabelOnWrap
              ? `poracode-composer-label-hideable truncate${forceHideLabel ? " is-hidden" : ""}`
              : "truncate"
          }
        >
          {currentValue}
        </span>
      )}
      {!iconOnly && (
        <ChevronDown
          data-collapse-tier={collapseTier}
          className={
            hideLabelOnWrap
              ? `poracode-composer-label-hideable size-3.5 text-muted${forceHideLabel ? " is-hidden" : ""}`
              : "size-3.5 text-muted"
          }
        />
      )}
    </Button>
  );

  const isVirtualized = normalizedOptions.length > LARGE_DROPDOWN_VIRTUALIZATION_THRESHOLD;
  const listBox =
    !mobile && isOpen ? (
      <ListBox
        aria-label={t`Options`}
        className={
          isVirtualized
            ? `poracode-menu max-h-60 overflow-y-auto overflow-x-hidden ${VIRTUALIZED_MENU_DROPDOWN_ITEM_CLASS}`
            : "poracode-menu max-h-60 overflow-y-auto"
        }
        items={normalizedOptions}
        selectedKeys={value ? new Set([value]) : new Set<string>()}
        selectionMode="single"
        disallowEmptySelection
        onSelectionChange={(keys: Selection) => {
          if (keys === "all") return;
          const selected = [...keys][0];
          if (selected !== undefined) {
            handleOpenChange(false);
            onChange(String(selected));
          }
        }}
      >
        {(option) => {
          const { description } = option;
          const rowContent = (
            <>
              {option.icon}
              <Label className="min-w-0 flex-1 truncate">{option.label}</Label>
              {option.hint && (
                <span className="ms-auto min-w-0 truncate text-xs text-muted">{option.hint}</span>
              )}
            </>
          );
          return (
            <ListBox.Item
              id={option.id}
              textValue={option.label}
              {...(description
                ? { "aria-label": option.hint ? `${option.label} ${option.hint}` : option.label }
                : {})}
              className="focus-visible:outline-none"
            >
              {description ? (
                ({ isFocusVisible }) => (
                  <>
                    <ListBox.ItemIndicator className="pointer-events-none" />
                    <OptionMenuDescribedRow
                      description={description}
                      isFocusVisible={isFocusVisible}
                    >
                      {rowContent}
                    </OptionMenuDescribedRow>
                  </>
                )
              ) : (
                <>
                  <ListBox.ItemIndicator className="pointer-events-none" />
                  {rowContent}
                </>
              )}
            </ListBox.Item>
          );
        }}
      </ListBox>
    ) : null;

  // On mobile the drawer renders full-width rows with finger-sized tap targets
  // (the desktop ListBox rows are ~28px), mirroring the mobile shell's SheetMenu.
  // Keep building while `mobile` is true so BottomSheet retains rows during exit.
  const mobileList = mobile ? (
    <div className="m-sheet-list">
      {normalizedOptions.map((option) => (
        <button
          key={option.id}
          type="button"
          className="m-sheet-action"
          aria-pressed={option.id === value || undefined}
          onClick={() => {
            handleOpenChange(false);
            onChange(option.id);
          }}
        >
          {option.icon}
          {option.description ? (
            <div className="flex min-w-0 flex-1 flex-col items-start text-left">
              <span className="w-full truncate">{option.label}</span>
              <span className="w-full whitespace-normal text-xs leading-snug text-muted">
                {option.description}
              </span>
            </div>
          ) : (
            <span className="min-w-0 flex-1 truncate">{option.label}</span>
          )}
          {option.hint ? <span className="shrink-0 text-xs text-muted">{option.hint}</span> : null}
          {option.id === value ? <Check className="size-4 shrink-0 text-accent" /> : null}
        </button>
      ))}
    </div>
  ) : null;

  const desktopTrigger = effectiveTooltip ? (
    <Tooltip>
      {button}
      <Tooltip.Content placement="top">{effectiveTooltip}</Tooltip.Content>
    </Tooltip>
  ) : (
    button
  );

  return (
    <ResponsiveMenuSurface
      isOpen={isOpen}
      onOpenChange={handleOpenChange}
      onEscapeDismiss={props.onEscapeDismiss}
      dismissOnEscape={(event, tabbed) => {
        // Arrow navigation opens row help. Its first Escape belongs to the
        // tooltip, while Tab navigation dismisses the entire picker.
        const option =
          event.target instanceof Element ? event.target.closest('[role="option"]') : null;
        return tabbed || !option?.querySelector("[data-row-tooltip][aria-describedby]");
      }}
      label={resolvedPlaceholder}
      // Mobile drops the tooltip wrapper (no hover) and presses open the drawer.
      trigger={mobile ? button : desktopTrigger}
      placement="top"
      contentClassName={isVirtualized ? "w-64 p-0" : "p-0"}
      dialogClassName="overflow-hidden"
    >
      {mobile ? (
        mobileList
      ) : isVirtualized ? (
        <Virtualizer
          layout={ListLayout}
          layoutOptions={{ padding: 4, rowHeight: MENU_DROPDOWN_ROW_HEIGHT }}
        >
          {listBox}
        </Virtualizer>
      ) : (
        listBox
      )}
    </ResponsiveMenuSurface>
  );
}
