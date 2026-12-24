import { afterEach, describe, expect, it, vi } from "vitest";
import { RemoteDesktopClient } from "@/shared/remote/client";
import { localImageCoordinateQuery, withLocalImageRevision } from "@/shared/localImageRevision";
import { toLocalFileUrl } from "@/shared/promptContent";
import { resolveRemoteBridgeLocalImagePath, setRemoteBridgeClient } from "./remoteBridge";

afterEach(() => {
  setRemoteBridgeClient(null);
  vi.restoreAllMocks();
});

describe("paired-host local image path decoder", () => {
  it.each([
    ["win32", "C:\\shots\\image%25.png", "C:/shots/image%25.png"],
    ["linux", "/C:/shots/image.png", "/C:/shots/image.png"],
    ["darwin", "/tmp/image%25.png", "/tmp/image%25.png"],
    [null, "C:\\shots\\image.png", "C:/shots/image.png"],
    [null, "\\\\server\\share\\image.png", "//server/share/image.png"],
  ] as const)(
    "keeps the existing %s decode without requesting bytes",
    (platform, path, expected) => {
      const client = new RemoteDesktopClient("https://decoder.test/", "access");
      const fetch = vi.spyOn(client, "fetchTicketedImageBytes");
      setRemoteBridgeClient(client, platform);
      expect(resolveRemoteBridgeLocalImagePath(toLocalFileUrl(path))).toBe(expected);
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  it("keeps the message revision out of the host path", () => {
    setRemoteBridgeClient(new RemoteDesktopClient("https://decoder.test/", "access"), "win32");
    const url = withLocalImageRevision(toLocalFileUrl("C:\\shots\\image.png"), "item/1&x");
    const query = localImageCoordinateQuery(resolveRemoteBridgeLocalImagePath(url));
    expect(Object.fromEntries(query)).toEqual({ path: "C:/shots/image.png", rev: "item/1&x" });
  });
});
