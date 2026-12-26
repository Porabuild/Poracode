import { ContentSurface } from "@/renderer/components/common/ContentSurface";
import { IconButton } from "@/renderer/components/common/IconButton";
import { InlineAlert } from "@/renderer/components/common/InlineAlert";
import { Input } from "@/renderer/components/common/Input";
import { Modal } from "@/renderer/components/common/Modal";
import { Button, PixelLoader } from "@/renderer/components/common";
import { Trans, useLingui } from "@lingui/react/macro";
import { useState } from "react";
import { Plus, RefreshCw, Trash2 } from "lucide-react";
import { RECOMMENDED_PLUGIN_CATALOGS } from "@/shared/plugins/marketplaces";
import { useDelayedLoading, type PluginCatalogController } from "./usePluginCatalog";

export function PluginCatalogBrowser(props: {
  controller: PluginCatalogController;
  isOpen: boolean;
  onClose: () => void;
}) {
  const { t, i18n } = useLingui();
  const [source, setSource] = useState("");
  const { result, run, busy, error } = props.controller;
  const showBusy = useDelayedLoading(busy);

  const missingRecommended = RECOMMENDED_PLUGIN_CATALOGS.filter(
    (catalog) =>
      !result.catalogs.some(
        (item) => item.source.type === "git" && item.source.url === catalog.url,
      ),
  );

  return (
    <Modal
      isOpen={props.isOpen}
      onClose={props.onClose}
      size="md"
      closeButtonLabel={t`Close`}
      title={<Trans>Marketplace sources</Trans>}
      bodyClassName="gap-4"
      footer={
        <Modal.CancelButton>
          <Trans>Close</Trans>
        </Modal.CancelButton>
      }
    >
      {result.catalogs.length > 0 ? (
        <ContentSurface variant="group" className="divide-y divide-[var(--hairline-soft)]">
          {result.catalogs.map((catalog) => {
            const location =
              catalog.source.type === "git" ? catalog.source.url : catalog.source.path;
            return (
              <section
                key={catalog.id}
                aria-label={catalog.name}
                className="flex items-start gap-3 px-3.5 py-2.5"
              >
                <div className="min-w-0 flex-1">
                  <h3
                    className="truncate text-[13px] font-medium text-foreground"
                    title={catalog.name}
                  >
                    {catalog.name}
                  </h3>
                  <p className="mt-0.5 truncate text-[11px] text-muted" title={location}>
                    {location}
                  </p>
                  <p className="mt-1 text-[11px] leading-snug text-muted/80">
                    {catalog.source.type === "git" ? (
                      <>
                        {t`Reference`}: {catalog.source.ref ?? "HEAD"}
                        {" · "}
                      </>
                    ) : null}
                    <span>
                      {catalog.refreshedAt === 0 ? (
                        <Trans>Not loaded</Trans>
                      ) : (
                        <>
                          {t`Plugins`}: {catalog.entries.length} ·{" "}
                          {i18n.date(catalog.refreshedAt, {
                            dateStyle: "medium",
                            timeStyle: "short",
                          })}
                        </>
                      )}
                    </span>
                  </p>
                </div>
                <div className="flex shrink-0 items-center gap-0.5 pt-0.5">
                  <IconButton
                    iconSize="md"
                    tone="muted"
                    isDisabled={busy}
                    aria-label={t`Refresh ${catalog.name}`}
                    onPress={() => void run({ action: "refresh", catalogId: catalog.id })}
                  >
                    <RefreshCw className="size-3.5" />
                  </IconButton>
                  <IconButton
                    iconSize="md"
                    tone="muted"
                    className="hover:text-danger"
                    aria-label={t`Remove marketplace`}
                    isDisabled={busy}
                    onPress={() => void run({ action: "remove-source", catalogId: catalog.id })}
                  >
                    <Trash2 className="size-3.5" />
                  </IconButton>
                </div>
              </section>
            );
          })}
        </ContentSurface>
      ) : null}

      <p className="text-[11px] text-muted">
        <Trans>Removing a source keeps its installed plugins.</Trans>
      </p>

      <div className="space-y-2.5">
        <div>
          <h3 className="text-xs font-semibold text-foreground">
            <Trans>Add a source</Trans>
          </h3>
          <p className="mt-0.5 text-xs text-muted">
            <Trans>
              Add a public Git repository or a local marketplace. Review supported components before
              installing.
            </Trans>
          </p>
        </div>
        <div className="flex items-stretch gap-2">
          <Input
            aria-label={t`Marketplace URL or local path`}
            placeholder={t`Marketplace URL or local path`}
            value={source}
            disabled={busy}
            onChange={(event) => setSource(event.target.value)}
            className="min-w-0 flex-1"
          />
          <Button
            size="sm"
            variant="tertiary"
            className="h-auto shrink-0"
            isDisabled={busy || !source.trim()}
            onPress={() =>
              void run({
                action: "add",
                source: source.trim().startsWith("https://")
                  ? { type: "git", url: source.trim() }
                  : { type: "local", path: source.trim() },
              }).then((value) => {
                if (value) setSource("");
              })
            }
          >
            <Trans>Add marketplace</Trans>
          </Button>
        </div>
        {missingRecommended.length > 0 ? (
          <div className="flex flex-wrap gap-1.5 pt-0.5">
            {missingRecommended.map((catalog) => (
              <span key={catalog.name} title={catalog.url}>
                <Button
                  size="sm"
                  variant="tertiary"
                  className="h-7 gap-1 px-2.5 text-xs"
                  isDisabled={busy}
                  onPress={() =>
                    void run({ action: "add", source: { type: "git", url: catalog.url } })
                  }
                >
                  <Plus className="size-3 text-muted" />
                  {t`Add ${catalog.name}`}
                </Button>
              </span>
            ))}
          </div>
        ) : null}
      </div>

      {showBusy ? (
        <div role="status" className="flex items-center gap-2 text-xs text-muted">
          <PixelLoader size="xs" aria-hidden />
          <Trans>Loading plugins and marketplaces…</Trans>
        </div>
      ) : null}

      {error ? (
        <InlineAlert tone="warning" role="alert" className="text-xs">
          <p>
            <Trans>
              Could not manage this plugin or marketplace. Check the source, compatibility, and
              local file changes, then try again.
            </Trans>
          </p>
        </InlineAlert>
      ) : null}
    </Modal>
  );
}
