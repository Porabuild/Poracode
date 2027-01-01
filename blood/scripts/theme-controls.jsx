// The same production wrappers and DOM slots are measured for each theme.
// Leaving out a data-slot silently loses compact minimum touch sizes.
import { MobileCircleButton } from "../../src/renderer/components/mobileComposer/MobileCircleButton";
import { BrandWordmark } from "../../src/renderer/components/common/BrandWordmark";
import { SidebarButton } from "../../src/renderer/components/common/SidebarButton";
import { ProjectAvatar } from "../../src/renderer/components/common/ProjectIcon";
import { ColorfulBadges, RemainingUsage } from "./renderer-settings";
import { ThreadContextIndicator } from "../../src/renderer/components/thread/ThreadContextIndicator";
import { ProviderUsageCircle } from "../../src/renderer/components/providers/ProviderUsageCircle";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { Button } from "../../src/renderer/components/common/Button";
import { ArrowUp, Mic, Plus } from "lucide-react";
import { Checkbox, SearchField } from "@heroui/react";
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { TextArea } from "../../src/renderer/components/common/TextArea";
import { Select } from "../../src/renderer/components/common/Select";
export { resetAdaptiveLayoutForTest } from "../../src/renderer/adaptiveLayout";
import { IconButton, iconButtonClass } from "../../src/renderer/components/common/IconButton";
import { ContentSurface } from "../../src/renderer/components/common/ContentSurface";
import { InlineAlert } from "../../src/renderer/components/common/InlineAlert";
import { EmptyState } from "../../src/renderer/components/common/EmptyState";
import { Input } from "../../src/renderer/components/common/Input";
import { ToggleSwitch } from "../../src/renderer/components/common/ToggleSwitch";
export { applyAppearancePreferences } from "../../src/renderer/theme/applyAppearancePrefs";

export function mountControls(element) {
  i18n.loadAndActivate({ locale: "en", messages: {} });
  const view = createRoot(element);
  const compact = document.documentElement.hasAttribute("data-compact-layout");
  flushSync(() =>
    view.render(
      <>
        <I18nProvider i18n={i18n}>
          <div data-rail-probe="">
            <SidebarButton iconOnly label="Search" icon={<Plus className="size-3.5" />} />
            <SidebarButton iconOnly label="Settings" icon={<Plus className="size-4" />} />
          </div>
          <div data-chrome-probe="">
            <button type="button" className="shrink-0 leading-none">
              <BrandWordmark className="text-sm text-foreground" />
            </button>
            <MobileCircleButton aria-label="Floating">
              <Plus className="size-5" />
            </MobileCircleButton>
            <MobileCircleButton aria-label="Header" surface="header">
              <Plus className="size-5" />
            </MobileCircleButton>
            {[false, true].map((active) => (
              <SidebarButton
                key={String(active)}
                size="xs"
                density="compact"
                className="poracode-sidebar-thread-row"
                isActive={active}
                icon={<Plus className="size-3.5" />}
                label={
                  <span className="flex flex-col gap-0.5">
                    <span className="h-[18px]">Title</span>
                    <span className="flex h-[18px] items-center">
                      <span className="flex min-w-0 flex-1 items-center gap-1 text-[10px] leading-4 text-muted">
                        <ProjectAvatar projectId="sample" fallbackName="Project" size="xs" />
                        <span className="truncate" data-thread-project="">
                          Project
                        </span>
                      </span>
                    </span>
                  </span>
                }
              />
            ))}
          </div>
          <div data-context-probe="">
            {[32, 75, 95, undefined].map((percent, i) => (
              <ThreadContextIndicator
                key={i}
                summary={{ percent, headline: "Context", detail: "Sample" }}
                isOpen={false}
                onToggle={() => {}}
              />
            ))}
          </div>
          <div data-usage-probe="">
            <ProviderUsageCircle kind="fixture" showProviderIcon={false} windows={undefined} />
            <RemainingUsage>
              <ProviderUsageCircle
                kind="fixture"
                showProviderIcon={false}
                windows={[{ id: "fixture", label: "Session", usedPercent: 100 }]}
              />
            </RemainingUsage>
          </div>
        </I18nProvider>
        <div data-avatar-probe="">
          <ProjectAvatar projectId="demo" fallbackName="Example" />
          <ProjectAvatar projectId="demo" fallbackName="Example" size="xs" />
          <ColorfulBadges>
            <ProjectAvatar projectId="demo" fallbackName="Example" />
          </ColorfulBadges>
        </div>
        {["sm", "md", "lg"].map((size) => (
          <div key={size} data-density={size}>
            <Button size={size} variant="primary">
              Action
            </Button>
            <Button size={size} variant="ghost" aria-label="Add" isIconOnly>
              +
            </Button>
            <Button size={size} variant="tertiary">
              <Plus />
              Add
            </Button>
            <Input size={size} aria-label="Name" placeholder="Name" />
          </div>
        ))}
        <Button size="sm" variant="tertiary" className="gap-1" data-compact-gap="">
          <Plus />
          Add
        </Button>
        {["xs", "sm", "md"].map((size) => (
          <div key={size} data-icon-probe={size}>
            <IconButton aria-label="Action" iconSize={size}>
              <Plus size={16} />
            </IconButton>
            <button type="button" className={iconButtonClass({ iconSize: size })}>
              +
            </button>
          </div>
        ))}
        <IconButton aria-label="Touch" compact>
          <Plus size={16} />
        </IconButton>
        <IconButton aria-label="New item" iconSize="md" tone="muted">
          <Plus size={16} />
        </IconButton>
        <Button variant="primary" isDisabled>
          Disabled
        </Button>
        <Button variant="danger">Remove</Button>
        <Button variant="tertiary" className="form-field">
          <Plus />
          Folder
        </Button>
        <div className={compact ? "m-compose-dock" : ""} data-expanded="" data-composer-sample="">
          <div data-draft-bubble="" className={compact ? "m-compose-bubble" : ""}>
            <div className={compact ? "m-draft" : ""}>
              <Button className="poracode-presentation-toggle" size="sm" variant="ghost">
                Chat
              </Button>
              <div data-poracode-composer="">
                <div className="poracode-composer-shell content-surface poracode-composer-shell--draft overflow-hidden">
                  <div data-composer-input-anchor="">
                    <div className="poracode-mention-input" data-placeholder="Draft" />
                  </div>
                  <div
                    className={
                      "poracode-composer-toolbar relative flex items-end justify-between gap-3" +
                      (compact ? " poracode-composer-toolbar--compact" : "")
                    }
                  >
                    <div className="flex shrink-0 items-end gap-1">
                      <Button
                        isIconOnly
                        variant="ghost"
                        size="sm"
                        aria-label="Attach"
                        className="poracode-composer-menu poracode-composer-add-menu min-w-9 px-2"
                      >
                        <Plus className="size-4" />
                      </Button>
                    </div>
                    <div className="poracode-composer-actions flex shrink-0 items-end gap-1">
                      <Button
                        className="poracode-composer-send"
                        aria-label="Send"
                        size="sm"
                        isIconOnly
                      >
                        <ArrowUp className="size-4" />
                      </Button>
                      <Button
                        className="poracode-composer-send"
                        aria-label="Launch"
                        size="sm"
                        isIconOnly
                        isDisabled
                      >
                        <ArrowUp className="size-4" />
                      </Button>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
        <div
          className={compact ? "m-thread-compose-dock" : ""}
          data-expanded=""
          data-reply-sample=""
        >
          <div className={compact ? "m-compose-bubble" : ""}>
            <div className="poracode-composer-shell content-surface overflow-hidden">
              <div data-composer-input-anchor="">
                <div
                  className="poracode-mention-input poracode-mention-input--compact"
                  data-placeholder="Reply"
                />
              </div>
              <div className="poracode-composer-toolbar poracode-composer-toolbar--compact relative flex items-end justify-between gap-3" />
            </div>
          </div>
        </div>
        <div className="m-thread-compose-dock">
          <div className="m-compose-bubble">
            <div className="poracode-composer-shell content-surface">
              <div className="poracode-composer-collapsed-add">
                <Button
                  isIconOnly
                  variant="ghost"
                  size="sm"
                  className="poracode-composer-menu poracode-composer-add-menu min-w-9 px-2"
                  aria-label="Attach from pill"
                >
                  <Plus className="size-4" />
                </Button>
              </div>
              <div className="poracode-composer-toolbar">
                <div className="poracode-composer-actions flex shrink-0 items-end gap-1">
                  <div data-composer-voice="">
                    <Button
                      isIconOnly
                      variant="ghost"
                      className="poracode-composer-menu min-w-9 px-2"
                      size="sm"
                      aria-label="Voice"
                    >
                      <Mic className="size-4" />
                    </Button>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
        <ContentSurface variant="group" data-common="rows">
          <div>First</div>
          <div>Last</div>
        </ContentSurface>
        {["default", "compact"].map((density) => (
          <InlineAlert
            key={density}
            tone="info"
            density={density}
            data-callout={density}
            icon={<Plus size={16} />}
            title="Status"
            action="Dismiss"
          >
            Message
          </InlineAlert>
        ))}
        {["compact", "default", "spacious"].map((density) => (
          <EmptyState
            key={density}
            density={density}
            framed
            data-empty={density}
            title="Empty"
            description="No results"
            icon={<Plus size={20} />}
            action="Retry"
          />
        ))}
        <div className="text-sm" data-probe-form="">
          <SearchField aria-label="Search">
            <SearchField.Group>
              <SearchField.SearchIcon />
              <SearchField.Input placeholder="Search…" />
              <SearchField.ClearButton aria-label="Clear" />
            </SearchField.Group>
          </SearchField>
          <TextArea rows={3} autoSize={false} aria-label="Description" placeholder="Description" />
          <I18nProvider i18n={i18n}>
            <Select
              value="choice"
              onChange={() => {}}
              options={[{ id: "choice", label: "Choice" }]}
            />
          </I18nProvider>
          <Checkbox aria-label="Toggle option">
            <Checkbox.Content className="w-full min-w-0 items-center gap-3">
              <Checkbox.Control className="shrink-0 border border-[var(--hairline-strong)] bg-surface-secondary shadow-none">
                <Checkbox.Indicator />
              </Checkbox.Control>
              <span>Toggle option</span>
            </Checkbox.Content>
          </Checkbox>
        </div>
        <ToggleSwitch aria-label="Toggle" />
        <ToggleSwitch aria-label="Unavailable" isDisabled />
        <ToggleSwitch aria-label="Selected unavailable" isSelected isDisabled />
      </>,
    ),
  );
  function get(selector) {
    const node = element.querySelector(selector);
    if (!node) throw Error("Missing renderer probe " + selector);
    return node;
  }
  return {
    buttons: ["sm", "md", "lg"].map((size) =>
      get('[data-density="' + size + '"] > .button--primary'),
    ),
    icons: ["sm", "md", "lg"].map((size) =>
      get('[data-density="' + size + '"] > .button--icon-only'),
    ),
    railItem: get('[data-rail-probe] button[aria-label="Search"]'),
    railFooter: get('[data-rail-probe] button[aria-label="Settings"]'),
    wordmark: get("[data-chrome-probe] > button"),
    floating: get('[data-chrome-probe] [aria-label="Floating"]'),
    headerAction: get('[data-chrome-probe] [aria-label="Header"]'),
    threadRow: get("[data-chrome-probe] .poracode-sidebar-thread-row"),
    activeThread: get("[data-chrome-probe] .poracode-sidebar-thread-row:last-child"),
    indicator: get('[data-context-probe] [data-tone="normal"]'),
    ringProgress: ["normal", "warning", "danger"].map((tone) =>
      get(
        '[data-context-probe] [data-tone="' +
          tone +
          '"] .poracode-context-indicator__ring-progress',
      ),
    ),
    unknownRing: get(
      '[data-context-probe] [data-tone="unknown"] .poracode-context-indicator__ring',
    ),
    ringTrack: get("[data-context-probe] .poracode-context-indicator__ring-track"),
    usageTrack: get("[data-usage-probe] > :first-child circle"),
    usageExhausted: get("[data-usage-probe] > :last-child circle"),
    avatar: get("[data-avatar-probe] > :nth-child(1)"),
    smallAvatar: get("[data-avatar-probe] > :nth-child(2)"),
    coloredAvatar: get("[data-avatar-probe] > :nth-child(3)"),
    tight: get("[data-compact-gap]"),
    toolbar: get('[aria-label="New item"]'),
    leading: ["sm", "md", "lg"].map((size) =>
      get('[data-density="' + size + '"] > .button--tertiary svg'),
    ),
    inputs: ["sm", "md", "lg"].map((size) => get('[data-density="' + size + '"] > .input')),
    iconProbes: ["xs", "sm", "md"].map((size) => get('[data-icon-probe="' + size + '"] > .button')),
    rawProbes: ["xs", "sm", "md"].map((size) =>
      get('[data-icon-probe="' + size + '"] > button:last-child'),
    ),
    touch: get('[aria-label="Touch"]'),
    groupRow: get('[data-common="rows"] > div:first-child'),
    alerts: ["default", "compact"].map((name) => get('[data-callout="' + name + '"]')),
    empties: ["compact", "default", "spacious"].map((name) => get('[data-empty="' + name + '"]')),
    composer: get('[aria-label="Send"]'),
    composerDisabled: get('[aria-label="Launch"]'),
    composerAdd: get('[aria-label="Attach"]'),
    composerMode: get(".poracode-presentation-toggle"),
    composerBubble: get("[data-draft-bubble]"),
    composerDraft: get("[data-composer-sample] .poracode-composer-shell"),
    composerReply: get("[data-reply-sample] .poracode-composer-shell"),
    compactAdd: get('[aria-label="Attach from pill"]'),
    compactMic: get('[aria-label="Voice"]'),
    disabled: get(".button--primary[data-disabled]"),
    track: get(".switch__control"),
    thumb: get(".switch__thumb"),
    switchNode: get(".switch"),
    disabledThumb: get(".switch[data-disabled]:not([data-selected]) .switch__thumb"),
    selectedDisabledThumb: get(".switch[data-disabled][data-selected] .switch__thumb"),
    searchGroup: get('[data-slot="search-field-group"]'),
    searchIcon: get('[data-slot="search-field-search-icon"]'),
    searchEdit: get('[data-slot="search-field-input"]'),
    searchClear: get('[data-slot="search-field-clear-button"]'),
    area: get('[data-slot="textarea"]'),
    checkbox: get('[data-slot="checkbox-content"]'),
    checkboxTrack: get('[data-slot="checkbox-control"]'),
    trigger: get('[data-slot="select-trigger"]'),
    selectValue: get('[data-slot="select-value"]'),
    chevron: get('[data-slot="select-default-indicator"]'),
    pickerGlyph: get(".form-field svg"),
    ghost: get(".button--ghost"),
    picker: get(".form-field"),
    danger: get(".button--danger"),
    unmount: () => view.unmount(),
  };
}
