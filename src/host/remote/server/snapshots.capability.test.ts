import { expect, it } from "vitest";
import type { RemoteServerContext } from "./context";
import { descriptor } from "./snapshots";

it("advertises cross-host reads only when the desktop composition wires them", () => {
  const context = (crossHostThreadReads: boolean): RemoteServerContext =>
    ({
      options: {
        appVersion: "test",
        identity: { desktopId: "desktop", label: "Desktop" },
        ...(crossHostThreadReads ? { crossHostThreadReads: true } : {}),
      },
      requireInfo: () => ({
        httpBaseUrl: "http://localhost:3000/",
        wsBaseUrl: "ws://localhost:3000/",
      }),
    }) as unknown as RemoteServerContext;
  expect(descriptor(context(true)).capabilities?.crossHostThreadReads).toEqual({ versions: [1] });
  expect(descriptor(context(false)).capabilities?.crossHostThreadReads).toBeUndefined();
  expect(descriptor(context(true)).capabilities?.threadConversationReads).toEqual({
    versions: [1],
  });
  expect(descriptor(context(false)).capabilities?.threadConversationReads).toEqual({
    versions: [1],
  });
});
