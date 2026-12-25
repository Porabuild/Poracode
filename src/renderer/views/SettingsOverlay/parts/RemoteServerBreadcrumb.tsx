import { Button, Dropdown, Label } from "@heroui/react";
import { Trans, useLingui } from "@lingui/react/macro";
import { ChevronDown } from "lucide-react";
import { desktopTitle } from "@/shared/remote/desktopLabel";
import { RemoteServerIcon } from "@/renderer/components/common/RemoteServerIcon";
import { useRemoteServersStore } from "@/renderer/state/remoteServersStore";
import { remoteConnectionKey } from "@/renderer/state/remoteServers/types";
import {
  SETTINGS_BREADCRUMB_CURRENT_CLASS,
  SETTINGS_BREADCRUMB_SWITCH_CLASS,
  SettingsBreadcrumb,
} from "./SettingsBreadcrumb";

function ConnectionIcon(props: { readonly connectionKey: string; readonly className: string }) {
  const status = useRemoteServersStore((state) => state.runtime[props.connectionKey]?.status);
  return <RemoteServerIcon status={status ?? "offline"} className={props.className} />;
}

/** `← Remote Environments / [Connection ▾]`, switching between saved connections. */
export function RemoteServerBreadcrumb(props: {
  readonly connectionKey: string;
  readonly title: string;
  readonly onBack: () => void;
  readonly onSelect: (connectionKey: string) => void;
}) {
  const { t } = useLingui();
  const servers = useRemoteServersStore((state) => state.servers);
  const current = (
    <>
      <ConnectionIcon connectionKey={props.connectionKey} className="size-3.5 text-muted" />
      <span className="truncate">{props.title}</span>
    </>
  );

  return (
    <SettingsBreadcrumb
      ariaLabel={t`Remote Environments`}
      parentLabel={<Trans>Remote Environments</Trans>}
      onBack={props.onBack}
    >
      {servers.length > 1 ? (
        <Dropdown>
          <Button
            size="sm"
            variant="ghost"
            aria-label={t`Switch connection`}
            className={SETTINGS_BREADCRUMB_SWITCH_CLASS}
          >
            {current}
            <ChevronDown className="size-3 shrink-0 text-muted" aria-hidden="true" />
          </Button>
          <Dropdown.Popover placement="bottom start">
            <Dropdown.Menu
              aria-label={t`Switch connection`}
              selectionMode="single"
              selectedKeys={[props.connectionKey]}
              onAction={(key) => props.onSelect(String(key))}
            >
              {servers.map((server) => {
                const connectionKey = remoteConnectionKey(server);
                const title = desktopTitle(server.label);
                return (
                  <Dropdown.Item key={connectionKey} id={connectionKey} textValue={title}>
                    <Dropdown.ItemIndicator />
                    <ConnectionIcon connectionKey={connectionKey} className="size-4 text-muted" />
                    <Label>{title}</Label>
                  </Dropdown.Item>
                );
              })}
            </Dropdown.Menu>
          </Dropdown.Popover>
        </Dropdown>
      ) : (
        <span className={SETTINGS_BREADCRUMB_CURRENT_CLASS}>{current}</span>
      )}
    </SettingsBreadcrumb>
  );
}
