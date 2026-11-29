import { useState } from "react";
import { remoteConnectionKey } from "@/renderer/state/remoteServers/types";
import { isBrowserClientRuntime } from "@/renderer/clientRuntime";
import {
  selectBrowserBridgeServer,
  useRemoteServersStore,
} from "@/renderer/state/remoteServersStore";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import { DesktopFontAccessPrompt } from "./fonts/DesktopFontAccessPrompt";
import {
  shouldPromptForWebPushPermission,
  WebPushPermissionPrompt,
} from "./push/WebPushPermissionPrompt";
import { usePushLifecycle } from "./push/usePushLifecycle";
import { usePushThreadDeepLink } from "./push/pushThreadDeepLink";

export function BrowserRuntimeServices() {
  return isBrowserClientRuntime() ? <ConnectedBrowserRuntimeServices /> : null;
}

function ConnectedBrowserRuntimeServices() {
  const notificationsEnabled = useSharedSettings((state) => state.notificationsEnabled);
  const [webPushPromptOpen, setWebPushPromptOpen] = useState(() =>
    shouldPromptForWebPushPermission(notificationsEnabled),
  );
  const server = useRemoteServersStore(selectBrowserBridgeServer);
  const connected = useRemoteServersStore(
    (state) =>
      server !== undefined && state.runtime[remoteConnectionKey(server)]?.status === "online",
  );

  usePushLifecycle({
    connected,
    activeDesktop: server
      ? {
          desktopId: remoteConnectionKey(server),
          endpoint: server.endpoint,
          accessToken: server.accessToken,
        }
      : null,
  });
  usePushThreadDeepLink();

  return (
    <>
      <WebPushPermissionPrompt onOpenChange={setWebPushPromptOpen} />
      <DesktopFontAccessPrompt deferred={webPushPromptOpen} />
    </>
  );
}
