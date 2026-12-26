import { Trans, useLingui } from "@lingui/react/macro";
import { Button } from "@/renderer/components/common";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import { TerminalFontPicker } from "./TerminalFontPicker";
import { SettingRow } from "./SettingsForm";
import { useInstalledFonts } from "./useInstalledFonts";

export function TerminalFontSetting() {
  const { t } = useLingui();
  const family = useSharedSettings((state) => state.terminalFontFamily);
  const setFamily = useSharedSettings((state) => state.setTerminalFontFamily);
  const { families, status, supported, loadFonts } = useInstalledFonts();
  const savedNotListed = family && !families.includes(family);
  // Compare common case variants without locale tailoring or normalizing the saved spelling.
  const savedMissing =
    family && !families.some((name) => name.toLowerCase() === family.toLowerCase());
  const options = [
    { id: "default", label: t`Default` },
    ...families.map((name) => ({ id: `font:${name}`, label: name })),
    ...(savedNotListed
      ? [
          {
            id: `font:${family}`,
            label: family,
            ...(status !== "ready"
              ? { detail: t`Saved font` }
              : savedMissing
                ? { detail: t`Unavailable — using default` }
                : {}),
          },
        ]
      : []),
  ];

  return (
    <SettingRow
      anchorId="terminal.terminalFontFamily"
      title={t`Terminal font face`}
      description={<Trans>Font family for agent and panel terminals.</Trans>}
    >
      <div className="flex max-w-full flex-col items-end gap-2">
        <TerminalFontPicker value={family} options={options} onChange={setFamily} />
        {supported && status !== "ready" && (
          <Button
            size="sm"
            variant="ghost"
            isDisabled={status === "loading"}
            onPress={() => void loadFonts()}
          >
            {status === "loading" ? (
              <Trans>Loading fonts…</Trans>
            ) : (
              <Trans>Load installed fonts</Trans>
            )}
          </Button>
        )}
        {!supported && (
          <span className="text-xs text-muted">
            <Trans>Installed-font selection is unavailable in this client.</Trans>
          </span>
        )}
        {status === "failed" && (
          <span role="status" className="text-xs text-muted">
            <Trans>
              Could not access installed fonts. You can keep the saved font or use Default.
            </Trans>
          </span>
        )}
      </div>
    </SettingRow>
  );
}
