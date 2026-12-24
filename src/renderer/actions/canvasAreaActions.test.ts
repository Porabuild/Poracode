import "@/renderer/testUtils/clientDraftDatabase";
import { expect, it, vi } from "vitest";
import type { Thread } from "@/shared/contracts";
import * as draftDatabase from "@/renderer/state/composerDrafts/clientDraftDatabase";
import { stageCanvasAreasInTerminal } from "./canvasAreaActions";

const bridge = vi.hoisted(() => ({
  saveClipboardImage: vi.fn<(input: { extension: string }) => Promise<string>>(),
  stageThreadInput: vi.fn<(input: { prompt: string }) => Promise<void>>(),
}));
vi.mock("@/renderer/bridge", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/renderer/bridge")>()),
  readBridge: () => bridge,
}));

it("names each image so that a CLI can read its path to the end", async () => {
  bridge.saveClipboardImage.mockResolvedValue("/tmp/a.png");
  bridge.stageThreadInput.mockResolvedValue(undefined);
  const stage = vi.spyOn(draftDatabase, "stageClientDraftAsset");
  const file = new File([new Uint8Array([1])], "My shop (2)-edited.png", { type: "image/png" });
  await stageCanvasAreasInTerminal({ id: "cli", projectId: "p" } as Thread, [
    { file, prompt: "Bigger" },
    { file, prompt: "Remove" },
  ]);
  expect(stage.mock.calls.map(([, name]) => name)).toEqual([
    "canvas-area-1.png",
    "canvas-area-2.png",
  ]);
});

it("types saved image paths followed by their prompts, without submitting", async () => {
  bridge.saveClipboardImage.mockResolvedValueOnce("/tmp/a.png").mockResolvedValueOnce("/tmp/b.png");
  bridge.stageThreadInput.mockResolvedValue(undefined);
  const file = new File([new Uint8Array([1])], "page-edited.png", { type: "image/png" });
  await stageCanvasAreasInTerminal({ id: "cli", projectId: "p" } as Thread, [
    { file, prompt: "Bigger", sourceUrl: "https://shop.test/" },
    { file, prompt: "Remove" },
  ]);
  expect(bridge.stageThreadInput).toHaveBeenCalledOnce();
  expect(bridge.stageThreadInput.mock.calls[0]![0]).toMatchObject({
    threadId: "cli",
    segments: [
      { kind: "attachment", path: "/tmp/a.png", mimeType: "image/png" },
      {
        kind: "text",
        content:
          "\n\nCanvas area 1 of 2 (image 1 of the last 2 attached), from https://shop.test/:\nBigger\n",
      },
      { kind: "attachment", path: "/tmp/b.png", mimeType: "image/png" },
      {
        kind: "text",
        content: "\n\nCanvas area 2 of 2 (image 2 of the last 2 attached):\nRemove\n",
      },
    ],
  });
});
