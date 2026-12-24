import { toast } from "@heroui/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useBrowserMirrorStore } from "@/renderer/browser/browserMirror";
import { useBrowserCanvasStore } from "@/renderer/state/browserCanvasStore";
import { useBrowserFindStore } from "@/renderer/state/browserFindStore";
import { useBrowserPanelStore } from "@/renderer/state/browserPanelStore";
import { openBrowserCanvas } from "./browserCanvasActions";

const mocks = vi.hoisted(() => ({
  native: true,
  capture: vi.fn<(input: { tabId: string }) => Promise<{ dataUrl: string | null }>>(),
}));
vi.mock("@/renderer/bridge", () => ({
  readBridge: () => ({ browserCapturePreview: mocks.capture }),
}));
vi.mock("@/renderer/clientRuntime", () => ({ hasClientCapability: () => mocks.native }));

const tab = { tabId: "tab", url: "https://shop.test/cart?step=2", title: "Cart" };
const image = {
  src: "data:image/png;base64,AA==",
  alt: "Cart",
  fileName: "shop.test.png",
  sourceUrl: tab.url,
};

const canvases = () => useBrowserCanvasStore.getState().canvases;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.native = true;
  mocks.capture.mockResolvedValue({ dataUrl: image.src });
  useBrowserPanelStore.setState({ tabs: [tab], activeTabId: "tab" } as never);
  useBrowserMirrorStore.setState({ frame: null });
  useBrowserCanvasStore.setState({ canvases: {} });
  vi.stubGlobal("devicePixelRatio", 2);
});

describe("openBrowserCanvas", () => {
  it("freezes the active tab at its own size, with its page and without the find bar", async () => {
    useBrowserFindStore.getState().open("tab");
    await openBrowserCanvas();
    expect(mocks.capture).toHaveBeenCalledWith({ tabId: "tab" });
    expect(canvases()).toMatchObject({ tab: { image, displayScale: 0.5 } });
    expect(useBrowserFindStore.getState().tabId).toBeNull();
  });

  it("fits a page that is shown as another device", async () => {
    useBrowserPanelStore.setState({
      tabs: [{ ...tab, deviceEmulation: { width: 390, height: 844, scale: 0.5 } }],
    } as never);
    await openBrowserCanvas();
    expect(canvases()["tab"]).toBeDefined();
    expect(canvases()["tab"]).not.toHaveProperty("displayScale");
  });

  it("opens nothing for a tab closed during the capture", async () => {
    const danger = vi.spyOn(toast, "danger").mockReturnValue("toast");
    mocks.capture.mockImplementation(async () => {
      useBrowserPanelStore.setState({ tabs: [], activeTabId: null });
      return { dataUrl: null };
    });
    await openBrowserCanvas();
    expect(canvases()).toEqual({});
    expect(danger).not.toHaveBeenCalled();
  });

  it("names the page the tab ended up on when it moved during the capture", async () => {
    const url = "https://shop.test/thanks";
    mocks.capture.mockImplementation(async () => {
      useBrowserPanelStore.setState({ tabs: [{ ...tab, url, title: "Thanks" }] } as never);
      return { dataUrl: image.src };
    });
    await openBrowserCanvas();
    expect(canvases()["tab"]!.image).toMatchObject({ sourceUrl: url, alt: "Thanks" });
  });

  it("uses the mirrored frame on a client without the native view", async () => {
    mocks.native = false;
    useBrowserMirrorStore.setState({
      frame: { tabId: "tab", dataUrl: "data:image/jpeg;base64,AA==", metadata: {} as never },
    });
    await openBrowserCanvas();
    expect(mocks.capture).not.toHaveBeenCalled();
    expect(canvases()["tab"]).toMatchObject({
      image: { ...image, src: "data:image/jpeg;base64,AA==" },
    });
    expect(canvases()["tab"]).not.toHaveProperty("displayScale");
  });

  it("says so when there is no picture, and never shows another tab's frame", async () => {
    const danger = vi.spyOn(toast, "danger").mockReturnValue("toast");
    mocks.capture.mockRejectedValue(new Error("gone"));
    await openBrowserCanvas();
    mocks.native = false;
    useBrowserMirrorStore.setState({
      frame: { tabId: "other", dataUrl: "data:,", metadata: {} as never },
    });
    await openBrowserCanvas();
    expect(danger).toHaveBeenCalledTimes(2);
    expect(canvases()).toEqual({});
  });

  it("does nothing on the browser's own pages", async () => {
    useBrowserPanelStore.setState({ tabs: [{ ...tab, internalPage: "downloads" }] } as never);
    await openBrowserCanvas();
    expect(mocks.capture).not.toHaveBeenCalled();
  });
});
