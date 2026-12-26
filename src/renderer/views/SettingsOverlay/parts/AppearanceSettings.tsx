import { startTransition, useState } from "react";
import { RotateCcw } from "lucide-react";
import { Trans, useLingui } from "@lingui/react/macro";
import {
  Slider,
  SliderFill,
  SliderOutput,
  SliderThumb,
  SliderTrack,
  ToggleButton,
  ToggleButtonGroup,
} from "@heroui/react";
import type { ThemeMode } from "@/shared/contracts";
import { defaultSharedSettings, type ChatWidth, type UiDensity } from "@/shared/settings";
import { isMac, isRemoteSession } from "@/renderer/bridge";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import { useResolvedAppearance } from "@/renderer/components/ui/provider";
import { getThemePreset } from "@/renderer/theme/themePresets";
import {
  applyAppearancePreferences,
  DEFAULT_INTERFACE_CONTRAST,
} from "@/renderer/theme/applyAppearancePrefs";
import { applySidebarGlassTint, sidebarGlassTintDefault } from "@/renderer/theme/sidebarGlass";
import { useNativeMaterialActive } from "@/renderer/hooks/useGlassState";
import { Button, ToggleSwitch } from "@/renderer/components/common";
import { iconButtonClass } from "@/renderer/components/common/IconButton";
import { AppearanceColorSchemeCards } from "./AppearanceColorSchemeCards";
import { AppearanceTypographySection } from "./AppearanceTypographySection";
import { SettingRow, SettingsGroup, SettingsPage, SettingsSection } from "./SettingsForm";
import { ThemeGallery } from "./ThemeGallery";
import { chatWidthOptions, uiDensityOptions, useLocalizedOptions } from "./settingsOptions";

function normalizeSliderValue(value: number | number[], fallback: number): number {
  return Array.isArray(value) ? (value[0] ?? fallback) : value;
}

function SegmentedSettingControl<T extends string>(props: {
  ariaLabel: string;
  value: T;
  options: ReadonlyArray<{ id: string; label: string }>;
  onChange: (value: T) => void;
}) {
  return (
    <ToggleButtonGroup
      aria-label={props.ariaLabel}
      className="h-7 shrink-0 [&_button]:h-7 [&_button]:min-h-0 [&_button]:min-w-0 [&_button]:px-2.5"
      selectionMode="single"
      disallowEmptySelection
      size="sm"
      selectedKeys={[props.value]}
      onSelectionChange={(keys) => {
        const next = [...keys][0] as T | undefined;
        if (next) startTransition(() => props.onChange(next));
      }}
    >
      {props.options.map((option) => (
        <ToggleButton key={option.id} id={option.id}>
          {option.label}
        </ToggleButton>
      ))}
    </ToggleButtonGroup>
  );
}

function PercentSlider(props: {
  ariaLabel: string;
  resetAriaLabel: string;
  resetTitle: string;
  minValue: number;
  maxValue: number;
  step: number;
  value: number;
  showReset: boolean;
  onChange: (next: number) => void;
  onChangeEnd: (next: number) => void;
  onReset: () => void;
}) {
  return (
    <Slider
      aria-label={props.ariaLabel}
      className="w-[220px] shrink-0"
      minValue={props.minValue}
      maxValue={props.maxValue}
      step={props.step}
      value={props.value}
      onChange={(next) => props.onChange(normalizeSliderValue(next, props.value))}
      onChangeEnd={(next) => props.onChangeEnd(normalizeSliderValue(next, props.value))}
    >
      <div className="mb-1.5 flex items-center justify-end gap-1">
        <SliderOutput className="text-xs tabular-nums text-muted">
          {(values) => `${values.state.getThumbValueLabel(0)}%`}
        </SliderOutput>
        <button
          type="button"
          aria-label={props.resetAriaLabel}
          title={props.resetTitle}
          onClick={props.onReset}
          className={`${iconButtonClass()} ${props.showReset ? "" : "invisible"}`}
        >
          <RotateCcw className="size-3.5" />
        </button>
      </div>
      <SliderTrack>
        <SliderFill />
        <SliderThumb />
      </SliderTrack>
    </Slider>
  );
}

export function AppearanceSettings() {
  const { t } = useLingui();
  const themeMode = useSharedSettings((state) => state.themeMode);
  const setThemeMode = useSharedSettings((state) => state.setThemeMode);
  const themePreset = useSharedSettings((state) => state.themePreset);
  const setThemePreset = useSharedSettings((state) => state.setThemePreset);
  const customThemes = useSharedSettings((state) => state.customThemes);
  const appearance = useResolvedAppearance();
  const activePreset = getThemePreset(themePreset, customThemes);
  const guiChatFontSize = useSharedSettings((state) => state.guiChatFontSize);
  const setGuiChatFontSize = useSharedSettings((state) => state.setGuiChatFontSize);
  const sidebarTranslucency = useSharedSettings((state) => state.sidebarTranslucency);
  const setSidebarTranslucency = useSharedSettings((state) => state.setSidebarTranslucency);
  const colorfulProjectBadges = useSharedSettings((state) => state.colorfulProjectBadges);
  const setColorfulProjectBadges = useSharedSettings((state) => state.setColorfulProjectBadges);
  const sidebarGlassTint = useSharedSettings((state) => state.sidebarGlassTint);
  const setSidebarGlassTint = useSharedSettings((state) => state.setSidebarGlassTint);
  const chatWidth = useSharedSettings((state) => state.chatWidth);
  const setChatWidth = useSharedSettings((state) => state.setChatWidth);
  const uiDensity = useSharedSettings((state) => state.uiDensity);
  const setUiDensity = useSharedSettings((state) => state.setUiDensity);
  const interfaceContrast = useSharedSettings((state) => state.interfaceContrast);
  const setInterfaceContrast = useSharedSettings((state) => state.setInterfaceContrast);
  const uiFontFamily = useSharedSettings((state) => state.uiFontFamily);
  const setUiFontFamily = useSharedSettings((state) => state.setUiFontFamily);
  const codeFontFamily = useSharedSettings((state) => state.codeFontFamily);
  const setCodeFontFamily = useSharedSettings((state) => state.setCodeFontFamily);
  const codeWordWrap = useSharedSettings((state) => state.codeWordWrap);
  const setCodeWordWrap = useSharedSettings((state) => state.setCodeWordWrap);
  const remote = isRemoteSession();

  const nativeMaterialActive = useNativeMaterialActive();
  const showGlassTintSlider = !remote && nativeMaterialActive;
  const glassTintOverride = sidebarGlassTint[appearance];
  const glassTintDefault = sidebarGlassTintDefault(appearance);
  const [glassTint, setGlassTint] = useState(glassTintOverride ?? glassTintDefault);
  const [prevGlassTintSeed, setPrevGlassTintSeed] = useState({
    appearance,
    override: glassTintOverride,
  });
  if (
    prevGlassTintSeed.appearance !== appearance ||
    prevGlassTintSeed.override !== glassTintOverride
  ) {
    setPrevGlassTintSeed({ appearance, override: glassTintOverride });
    setGlassTint(glassTintOverride ?? glassTintDefault);
  }

  const [contrastDraft, setContrastDraft] = useState(interfaceContrast);
  const [prevContrastSeed, setPrevContrastSeed] = useState(interfaceContrast);
  if (prevContrastSeed !== interfaceContrast) {
    setPrevContrastSeed(interfaceContrast);
    setContrastDraft(interfaceContrast);
  }

  const previewGlassTint = (pct: number) => {
    setGlassTint(pct);
    applySidebarGlassTint(document.documentElement, pct, true);
  };
  const resetGlassTint = () => {
    setGlassTint(glassTintDefault);
    applySidebarGlassTint(document.documentElement, null, true);
    startTransition(() => {
      setSidebarGlassTint(appearance, null);
    });
  };

  const previewContrast = (pct: number) => {
    setContrastDraft(pct);
    applyAppearancePreferences(document.documentElement, {
      chatWidth,
      uiDensity,
      interfaceContrast: pct,
      uiFontFamily,
      codeFontFamily,
      codeWordWrap,
    });
  };
  const resetContrast = () => {
    setContrastDraft(DEFAULT_INTERFACE_CONTRAST);
    startTransition(() => setInterfaceContrast(DEFAULT_INTERFACE_CONTRAST));
  };

  const hasGlassTintCustomization =
    !remote &&
    (sidebarGlassTint.light !== defaultSharedSettings.sidebarGlassTint.light ||
      sidebarGlassTint.dark !== defaultSharedSettings.sidebarGlassTint.dark);

  const hasCustomizations =
    themeMode !== defaultSharedSettings.themeMode ||
    themePreset !== defaultSharedSettings.themePreset ||
    chatWidth !== defaultSharedSettings.chatWidth ||
    uiDensity !== defaultSharedSettings.uiDensity ||
    interfaceContrast !== defaultSharedSettings.interfaceContrast ||
    colorfulProjectBadges !== defaultSharedSettings.colorfulProjectBadges ||
    sidebarTranslucency !== defaultSharedSettings.sidebarTranslucency ||
    hasGlassTintCustomization ||
    guiChatFontSize !== defaultSharedSettings.guiChatFontSize ||
    uiFontFamily !== defaultSharedSettings.uiFontFamily ||
    codeFontFamily !== defaultSharedSettings.codeFontFamily ||
    codeWordWrap !== defaultSharedSettings.codeWordWrap;

  const restoreDefaults = () => {
    if (!remote) {
      setGlassTint(glassTintDefault);
      applySidebarGlassTint(document.documentElement, null, true);
    }
    setContrastDraft(defaultSharedSettings.interfaceContrast);
    startTransition(() => {
      setThemeMode(defaultSharedSettings.themeMode);
      setThemePreset(defaultSharedSettings.themePreset);
      setChatWidth(defaultSharedSettings.chatWidth);
      setUiDensity(defaultSharedSettings.uiDensity);
      setInterfaceContrast(defaultSharedSettings.interfaceContrast);
      setColorfulProjectBadges(defaultSharedSettings.colorfulProjectBadges);
      setSidebarTranslucency(defaultSharedSettings.sidebarTranslucency);
      if (!remote) {
        setSidebarGlassTint("light", defaultSharedSettings.sidebarGlassTint.light);
        setSidebarGlassTint("dark", defaultSharedSettings.sidebarGlassTint.dark);
      }
      setGuiChatFontSize(defaultSharedSettings.guiChatFontSize);
      setUiFontFamily(defaultSharedSettings.uiFontFamily);
      setCodeFontFamily(defaultSharedSettings.codeFontFamily);
      setCodeWordWrap(defaultSharedSettings.codeWordWrap);
    });
  };

  const chatWidthOpts = useLocalizedOptions(chatWidthOptions);
  const uiDensityOpts = useLocalizedOptions(uiDensityOptions);

  return (
    <SettingsPage
      title={t`Appearance`}
      actions={
        hasCustomizations ? (
          <Button size="sm" variant="ghost" className="text-muted" onPress={restoreDefaults}>
            <RotateCcw className="size-3.5" />
            <Trans>Restore defaults</Trans>
          </Button>
        ) : null
      }
    >
      <SettingsSection title={t`Color scheme`} anchorId="appearance.mode">
        <AppearanceColorSchemeCards
          value={themeMode}
          preset={activePreset}
          onChange={(mode: ThemeMode) => {
            startTransition(() => setThemeMode(mode));
          }}
        />
      </SettingsSection>

      <SettingsSection title={t`Theme`} anchorId="appearance.theme">
        <ThemeGallery />
      </SettingsSection>

      <SettingsSection title={t`Interface`}>
        <SettingsGroup>
          <SettingRow
            anchorId="appearance.chatWidth"
            title={t`Chat width`}
            description={<Trans>Maximum width of the chat and composer column.</Trans>}
          >
            <SegmentedSettingControl<ChatWidth>
              ariaLabel={t`Chat width`}
              value={chatWidth}
              options={chatWidthOpts}
              onChange={setChatWidth}
            />
          </SettingRow>

          <SettingRow
            anchorId="appearance.uiDensity"
            title={t`UI density`}
            description={
              <Trans>Adjust spacing across panels and settings without resizing text.</Trans>
            }
          >
            <SegmentedSettingControl<UiDensity>
              ariaLabel={t`UI density`}
              value={uiDensity}
              options={uiDensityOpts}
              onChange={setUiDensity}
            />
          </SettingRow>

          <SettingRow
            anchorId="appearance.interfaceContrast"
            title={t`Contrast`}
            description={<Trans>Adjust border and divider contrast across the interface.</Trans>}
          >
            <PercentSlider
              ariaLabel={t`Contrast`}
              resetAriaLabel={t`Reset contrast to default`}
              resetTitle={t`Reset to default`}
              minValue={80}
              maxValue={140}
              step={10}
              value={contrastDraft}
              showReset={contrastDraft !== DEFAULT_INTERFACE_CONTRAST}
              onChange={previewContrast}
              onChangeEnd={(next) => startTransition(() => setInterfaceContrast(next))}
              onReset={resetContrast}
            />
          </SettingRow>

          <SettingRow
            anchorId="appearance.colorfulProjectBadges"
            title={t`Colorful project badges`}
            description={<Trans>Tint default project badges instead of using neutral tiles.</Trans>}
          >
            <ToggleSwitch
              aria-label={t`Colorful project badges`}
              isSelected={colorfulProjectBadges}
              onChange={(selected) => {
                startTransition(() => {
                  setColorfulProjectBadges(selected);
                });
              }}
            />
          </SettingRow>

          <SettingRow
            anchorId="appearance.translucentSidebar"
            title={t`Translucent sidebar`}
            description={
              remote
                ? t`Translucent tint on the sidebar.`
                : isMac()
                  ? t`Frost the sidebar with macOS vibrancy.`
                  : t`Frost the sidebar with system blur.`
            }
          >
            <ToggleSwitch
              aria-label={t`Translucent sidebar`}
              isSelected={sidebarTranslucency}
              onChange={(selected) => {
                startTransition(() => {
                  setSidebarTranslucency(selected);
                });
              }}
            />
          </SettingRow>

          {showGlassTintSlider ? (
            <SettingRow
              anchorId="appearance.sidebarFrosting"
              title={t`Sidebar frosting`}
              description={t`Tint opacity over the ${appearance}-mode sidebar blur.`}
            >
              <PercentSlider
                ariaLabel={t`Sidebar frosting`}
                resetAriaLabel={t`Reset sidebar frosting to default`}
                resetTitle={t`Reset to default`}
                minValue={0}
                maxValue={100}
                step={5}
                value={glassTint}
                showReset={glassTintOverride != null}
                onChange={previewGlassTint}
                onChangeEnd={(next) => startTransition(() => setSidebarGlassTint(appearance, next))}
                onReset={resetGlassTint}
              />
            </SettingRow>
          ) : null}
        </SettingsGroup>
      </SettingsSection>

      <AppearanceTypographySection />
    </SettingsPage>
  );
}
