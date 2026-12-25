import { describe, expect, it, vi } from "vitest";
import { disableWindowsCameraAccess } from "./windowsCameraAccess";

describe("disableWindowsCameraAccess", () => {
  it("limits Chromium to virtual cameras on Windows", () => {
    const appendSwitch = vi.fn<(name: string, value?: string) => void>();
    disableWindowsCameraAccess({ appendSwitch }, "win32");
    expect(appendSwitch.mock.calls).toEqual([["video-capture-use-virtual-devices-only"]]);
  });

  it.each(["darwin", "linux"] as const)("leaves %s unchanged", (platform) => {
    const appendSwitch = vi.fn<(name: string, value?: string) => void>();
    disableWindowsCameraAccess({ appendSwitch }, platform);
    expect(appendSwitch).not.toHaveBeenCalled();
  });
});
