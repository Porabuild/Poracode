import { startTransition } from "react";
import { Trans, useLingui } from "@lingui/react/macro";
import { Select, ToggleSwitch } from "@/renderer/components/common";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import {
  resolveCodeFontStack,
  resolveUiFontStack,
  SYSTEM_UI_FONT_SENTINEL,
} from "@/renderer/theme/applyAppearancePrefs";
import { fontSizeOptions } from "./settingsOptions";
import { SettingRow, SettingsGroup, SettingsSection } from "./SettingsForm";
import { TerminalFontPicker } from "./TerminalFontPicker";
import { useInstalledFonts } from "./useInstalledFonts";

const COMMON_UI_FONTS = ["Inter", "Segoe UI", "SF Pro Text", "IBM Plex Sans", "Roboto"];
const COMMON_CODE_FONTS = [
  "JetBrains Mono",
  "Cascadia Code",
  "Fira Code",
  "SF Mono",
  "Consolas",
  "Menlo",
];

export function AppearanceTypographySection() {
  const { t } = useLingui();
  const guiChatFontSize = useSharedSettings((state) => state.guiChatFontSize);
  const setGuiChatFontSize = useSharedSettings((state) => state.setGuiChatFontSize);
  const uiFontFamily = useSharedSettings((state) => state.uiFontFamily);
  const setUiFontFamily = useSharedSettings((state) => state.setUiFontFamily);
  const codeFontFamily = useSharedSettings((state) => state.codeFontFamily);
  const setCodeFontFamily = useSharedSettings((state) => state.setCodeFontFamily);
  const codeWordWrap = useSharedSettings((state) => state.codeWordWrap);
  const setCodeWordWrap = useSharedSettings((state) => state.setCodeWordWrap);

  const { families: installedFonts } = useInstalledFonts();
  const uiFontCandidates =
    installedFonts.length > 0
      ? installedFonts
      : Array.from(
          new Set([
            ...COMMON_UI_FONTS,
            ...(uiFontFamily && uiFontFamily !== SYSTEM_UI_FONT_SENTINEL ? [uiFontFamily] : []),
          ]),
        );
  const uiFontOptions = [
    { id: "default", label: t`Geist (Default)` },
    { id: `font:${SYSTEM_UI_FONT_SENTINEL}`, label: t`System UI` },
    ...uiFontCandidates.map((name) => ({ id: `font:${name}`, label: name })),
  ];

  const codeFontCandidates =
    installedFonts.length > 0
      ? installedFonts
      : Array.from(new Set([...COMMON_CODE_FONTS, ...(codeFontFamily ? [codeFontFamily] : [])]));
  const codeFontOptions = [
    { id: "default", label: t`Geist Mono (Default)` },
    ...codeFontCandidates.map((name) => ({ id: `font:${name}`, label: name })),
  ];

  const uiPreviewFont = resolveUiFontStack(uiFontFamily) ?? undefined;
  const codePreviewFont = resolveCodeFontStack(codeFontFamily) ?? undefined;

  return (
    <SettingsSection title={t`Typography`}>
      <SettingsGroup>
        <div
          id="appearance.uiFont"
          data-settings-anchor="appearance.uiFont"
          className="scroll-mt-4 space-y-3 px-4 py-3.5"
        >
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="min-w-0">
              <p className="text-sm font-medium text-foreground">
                <Trans>Interface &amp; chat font</Trans>
              </p>
              <p className="mt-0.5 text-xs text-muted">
                <Trans>Font family and base text size for chat messages.</Trans>
              </p>
            </div>
            <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2">
              <TerminalFontPicker
                ariaLabel={t`Interface & chat font`}
                value={uiFontFamily}
                options={uiFontOptions}
                onChange={(next) => {
                  startTransition(() => setUiFontFamily(next));
                }}
              />
              <div
                id="appearance.guiChatFontSize"
                data-settings-anchor="appearance.guiChatFontSize"
                className="scroll-mt-4"
              >
                <Select
                  aria-label={t`GUI chat font size`}
                  className="w-[100px] shrink-0"
                  options={fontSizeOptions}
                  value={String(guiChatFontSize)}
                  onChange={(value) => {
                    startTransition(() => {
                      setGuiChatFontSize(Number.parseInt(value, 10) || 13);
                    });
                  }}
                />
              </div>
            </div>
          </div>

          <div
            aria-hidden="true"
            className="rounded-[6px] border border-[var(--hairline-soft)] bg-[var(--background)] px-3.5 py-2.5 leading-relaxed text-foreground"
            style={{
              fontFamily: uiPreviewFont,
              fontSize: `${guiChatFontSize}px`,
            }}
          >
            <span>
              <Trans>Updated the layout tokens in</Trans>{" "}
            </span>
            <code
              className="rounded bg-foreground/[0.08] px-1.5 py-0.5 text-[0.9em]"
              style={{ fontFamily: codePreviewFont }}
            >
              SettingsForm.tsx
            </code>
            <span>
              {" "}
              <Trans>and verified alignment across light and dark themes.</Trans>
            </span>
          </div>
        </div>

        <div
          id="appearance.codeFont"
          data-settings-anchor="appearance.codeFont"
          className="scroll-mt-4 space-y-3 px-4 py-3.5"
        >
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="min-w-0">
              <p className="text-sm font-medium text-foreground">
                <Trans>Code font</Trans>
              </p>
              <p className="mt-0.5 text-xs text-muted">
                <Trans>Monospace font for code blocks, inline code, and diffs.</Trans>
              </p>
            </div>
            <TerminalFontPicker
              ariaLabel={t`Code font`}
              value={codeFontFamily}
              options={codeFontOptions}
              onChange={(next) => {
                startTransition(() => setCodeFontFamily(next));
              }}
            />
          </div>

          <div
            aria-hidden="true"
            className="overflow-hidden rounded-[6px] border border-[var(--hairline-soft)] bg-[var(--background)] text-xs"
            style={{ fontFamily: codePreviewFont }}
          >
            <div className="flex items-center justify-between border-b border-[var(--hairline-soft)] px-3 py-1.5 text-[11px] text-muted">
              <span>src/formatUser.ts</span>
              <span className="flex items-center gap-1.5 tabular-nums">
                <span className="text-danger">-1</span>
                <span className="text-success">+1</span>
              </span>
            </div>
            <div
              className={`divide-y divide-transparent py-1.5 text-[12px] leading-5 ${
                codeWordWrap ? "whitespace-pre-wrap break-words" : "overflow-x-auto whitespace-pre"
              }`}
            >
              <div className="flex gap-3 px-3 text-muted">
                <span className="w-4 shrink-0 select-none text-right opacity-50">1</span>
                <span className="text-foreground/90">
                  export function formatUser(user: User) &#123;
                </span>
              </div>
              <div className="flex gap-3 bg-danger/10 px-3 text-danger">
                <span className="w-4 shrink-0 select-none text-right opacity-65">2</span>
                <span> return user.name.toUpperCase();</span>
              </div>
              <div className="flex gap-3 bg-success/10 px-3 text-success">
                <span className="w-4 shrink-0 select-none text-right opacity-65">2</span>
                <span>
                  {" "}
                  return `$&#123;user.name&#125; &lt;$&#123;user.email&#125;&gt;`; // 0O 1lI —
                  formatted display name with fallback address
                </span>
              </div>
              <div className="flex gap-3 px-3 text-muted">
                <span className="w-4 shrink-0 select-none text-right opacity-50">3</span>
                <span className="text-foreground/90">&#125;</span>
              </div>
            </div>
          </div>
        </div>

        <SettingRow
          anchorId="appearance.codeWordWrap"
          title={t`Word wrap`}
          description={<Trans>Wrap long lines in code blocks and diffs.</Trans>}
        >
          <ToggleSwitch
            aria-label={t`Word wrap`}
            isSelected={codeWordWrap}
            onChange={(selected) => {
              startTransition(() => setCodeWordWrap(selected));
            }}
          />
        </SettingRow>
      </SettingsGroup>
    </SettingsSection>
  );
}
