import { CREATOR_X_URL, PORACODE_REPO_URL, PORACODE_X_URL } from "@/shared/communityLinks";
import { Button } from "@heroui/react";
import { Download, ExternalLink, RefreshCw } from "lucide-react";
import { Trans, useLingui } from "@lingui/react/macro";
import { readBridge } from "@/renderer/bridge";
import { PixelLoader } from "@/renderer/components/common";
import { ContentSurface } from "@/renderer/components/common/ContentSurface";
import { updateDownloadDisplay } from "@/renderer/state/updateDownloadDisplay";
import { useUpdateStore } from "@/renderer/state/updateStore";
import { BrandWordmark } from "@/renderer/components/common/BrandWordmark";
import { productNameFor } from "@/shared/channel";
import { SettingsGroup, SettingsPage, SettingsSection } from "./SettingsForm";
import appIconStableUrl from "../../../../../build/icon.png";
import appIconNightlyUrl from "../../../../../build/icon-nightly.png";

const WEBSITE_URL = "https://poracode.com/";
const currentYear = new Date().getFullYear();

function AboutLinkRow(props: { href: string; children: React.ReactNode }) {
  return (
    <button
      type="button"
      className="flex w-full items-center justify-between gap-3 px-4 py-2.5 text-left text-sm text-foreground transition-colors hover:bg-[var(--row-hover)]"
      onClick={() => void readBridge().openExternal(props.href)}
    >
      <span className="min-w-0 truncate">{props.children}</span>
      <ExternalLink className="size-3.5 shrink-0 text-muted" />
    </button>
  );
}

function UpdateButton() {
  const { t } = useLingui();
  const phase = useUpdateStore((s) => s.phase);
  const version = useUpdateStore((s) => s.version);
  const downloadPercent = useUpdateStore((s) => s.downloadPercent);
  const transferred = useUpdateStore((s) => s.downloadTransferred);
  const total = useUpdateStore((s) => s.downloadTotal);

  if (phase === "checking") {
    return (
      <Button size="sm" isDisabled variant="ghost">
        <PixelLoader size="sm" />
        <Trans>Checking…</Trans>
      </Button>
    );
  }

  if (phase === "downloading") {
    const { determinate, percent, byteLine } = updateDownloadDisplay(
      downloadPercent,
      transferred,
      total,
    );

    return (
      <div
        className="flex items-center gap-2.5 text-xs text-muted"
        role="progressbar"
        aria-label={t`Downloading update`}
        aria-valuemin={0}
        aria-valuemax={100}
        {...(determinate ? { "aria-valuenow": percent } : {})}
      >
        <Download className="size-3.5 shrink-0 animate-pulse text-foreground" />
        {byteLine ? <span className="whitespace-nowrap tabular-nums">{byteLine}</span> : null}
        <div className="h-1 w-20 overflow-hidden rounded-full bg-[var(--row-active)]">
          <div
            className={`h-full rounded-full bg-foreground ${
              determinate ? "transition-[width] duration-300" : "w-1/2 animate-pulse"
            }`}
            style={determinate ? { width: `${percent}%` } : undefined}
          />
        </div>
        {determinate ? (
          <span className="w-8 text-right tabular-nums text-foreground">{percent}%</span>
        ) : null}
      </div>
    );
  }

  if (phase === "downloaded") {
    const label = version ? t`Install v${version}` : t`Install update`;
    return (
      <Button size="sm" variant="tertiary" onPress={() => void readBridge().installUpdate()}>
        <RefreshCw className="size-3.5" />
        {label}
      </Button>
    );
  }

  return (
    <Button
      size="sm"
      variant="secondary"
      onPress={() =>
        void readBridge()
          .checkForUpdate()
          .catch((error: unknown) => {
            console.error("[poracode][updates] check-for-update failed", error);
          })
      }
    >
      <Trans>Check for updates</Trans>
    </Button>
  );
}

export function AboutSettings() {
  const { t } = useLingui();
  const bridge = readBridge();
  const productName = productNameFor(bridge.channel);
  const appIconUrl = bridge.channel === "nightly" ? appIconNightlyUrl : appIconStableUrl;

  return (
    <SettingsPage title={t`About`}>
      <ContentSurface className="flex items-center gap-4 p-4">
        <img src={appIconUrl} alt={productName} className="size-12 shrink-0 rounded-lg" />
        <div className="min-w-0 flex-1">
          <p className="text-lg text-foreground">
            <BrandWordmark />
          </p>
          <p className="text-xs text-muted">
            <Trans>Universal AI agent orchestrator.</Trans>
          </p>
        </div>
        <div className="shrink-0">
          <UpdateButton />
        </div>
      </ContentSurface>

      <SettingsSection title={t`Build`}>
        <SettingsGroup>
          <div className="flex items-center justify-between gap-4 px-4 py-3">
            <p className="text-sm font-medium text-foreground">
              <Trans comment="About page label: app version row">Version</Trans>
            </p>
            <p className="font-mono text-xs text-muted">{bridge.appVersion}</p>
          </div>

          <div className="flex items-center justify-between gap-4 px-4 py-3">
            <p className="text-sm font-medium text-foreground">
              <Trans comment="About page label: release channel (stable/nightly)">Channel</Trans>
            </p>
            <p className="text-sm capitalize text-muted">{bridge.channel}</p>
          </div>

          <div className="flex items-center justify-between gap-4 px-4 py-3">
            <p className="text-sm font-medium text-foreground">
              <Trans comment="About page label: Electron framework version">Electron</Trans>
            </p>
            <p className="font-mono text-xs text-muted">{bridge.electronVersion}</p>
          </div>

          <div className="flex items-center justify-between gap-4 px-4 py-3">
            <p className="text-sm font-medium text-foreground">
              <Trans comment="About page label: software license row">License</Trans>
            </p>
            <p className="text-sm text-muted">Apache-2.0</p>
          </div>
        </SettingsGroup>
      </SettingsSection>

      <SettingsSection title={t`Links`}>
        <SettingsGroup>
          <AboutLinkRow href={WEBSITE_URL}>
            <Trans comment="External link to the product website">Website</Trans>
          </AboutLinkRow>
          <AboutLinkRow href={PORACODE_REPO_URL}>
            <Trans>GitHub Repository</Trans>
          </AboutLinkRow>
          <AboutLinkRow href={PORACODE_X_URL}>
            <Trans>Poracode on X</Trans>
          </AboutLinkRow>
          <AboutLinkRow href={CREATOR_X_URL}>
            <Trans>Creator on X</Trans>
          </AboutLinkRow>
          <AboutLinkRow href={`${PORACODE_REPO_URL}/releases`}>
            <Trans comment="Link to the list of release notes">Changelog</Trans>
          </AboutLinkRow>
          <AboutLinkRow href={`${PORACODE_REPO_URL}/issues`}>
            <Trans>Report an Issue</Trans>
          </AboutLinkRow>
          <AboutLinkRow href={`${PORACODE_REPO_URL}/blob/master/LICENSE`}>
            <Trans comment="Link to the license file">License</Trans>
          </AboutLinkRow>
        </SettingsGroup>
      </SettingsSection>

      <p className="px-0.5 text-xs text-muted">
        <Trans>&copy; {currentYear} Serhii Vecherenko. All rights reserved.</Trans>
      </p>
    </SettingsPage>
  );
}
