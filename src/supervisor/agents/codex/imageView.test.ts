import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { describe, expect, it, vi } from "vitest";
import { estimateRuntimeEventBytes } from "@/shared/runtimeEventSize";
import type { RuntimeEvent } from "@/shared/contracts";
import type { SupervisorEvent } from "@/shared/ipc";
import {
  RUNTIME_EVENT_MAX_SINGLE_EVENT_BYTES,
  RuntimeEventBuffer,
} from "../../runtime/threadSession/runtimeEventBuffer";
import { RuntimeEventRouter } from "../../runtime/threadSession/runtimeEventRouter";
import { createGradientPng } from "../../runtime/transcriptImage.testFixtures";
import { TRANSCRIPT_IMAGE_EVENT_BUDGET_BYTES } from "../../runtime/transcriptImageEncoding";
import { createCodexMapperState, mapCodexNotification } from "./canonicalMapping";
import { readCodexImageViewPreview } from "./canonicalMapping/toolExtraction";
import { setupCodexStructuredSession } from "./structuredSessionTestHarness";

describe("Codex image view admission", () => {
  it.each(["imageView", "imageGeneration"])(
    "finishes a large %s tool and the next turn without overflowing canonical admission",
    async (type) => {
      const dir = await mkdtemp(join(tmpdir(), "poracode-codex-large-image-"));
      try {
        const path = join(dir, "display.png");
        const source = await sharp(randomBytes(2048 * 1200 * 3), {
          raw: { width: 2048, height: 1200, channels: 3 },
        })
          .png()
          .toBuffer();
        await writeFile(path, source);
        // The previous released shape put the entire original in one completion.
        expect(
          estimateRuntimeEventBytes({
            type: "item.completed",
            threadId: "local-thread",
            itemId: "image",
            payload: {
              status: "success",
              images: [`data:image/png;base64,${source.toString("base64")}`],
            },
          }),
        ).toBeGreaterThan(8 * 1024 * 1024);

        const harness = setupCodexStructuredSession();
        const item =
          type === "imageView"
            ? { id: "image", type, path }
            : { id: "image", type, fileId: "file-generated" };
        harness.notify("item/started", { threadId: "provider-thread", item });
        harness.notify("item/completed", {
          threadId: "provider-thread",
          item: {
            ...item,
            ...(type === "imageGeneration" ? { savedPath: path, status: "completed" } : {}),
          },
        });
        harness.notify("turn/completed", {
          threadId: "provider-thread",
          turn: { id: "turn-1", status: "completed" },
        });
        await vi.waitFor(
          () =>
            expect(
              harness.events.some(
                (event) =>
                  event.type === "item.completed" &&
                  !!(event.payload as { images?: string[] }).images,
              ),
            ).toBe(true),
          { timeout: 10_000 },
        );
        const previewEvent = harness.events.find((event) => event.type === "item.completed")!;
        const image = (previewEvent as { payload: { images: string[] } }).payload.images[0]!;
        const previewBytes = Buffer.from(image.split(",")[1]!, "base64");
        const metadata = await sharp(previewBytes).metadata();
        // The original exceeds the event budget, so it is re-encoded at full
        // pixel size rather than shrunk to the old 1600px bound.
        expect(metadata.format).toBe("webp");
        expect(metadata.width).toBe(2048);
        expect(previewBytes.length).toBeLessThanOrEqual(TRANSCRIPT_IMAGE_EVENT_BUDGET_BYTES);
        expect(estimateRuntimeEventBytes(previewEvent)).toBeLessThan(
          RUNTIME_EVENT_MAX_SINGLE_EVENT_BYTES,
        );
        const started = harness.events.find((event) => event.type === "item.started")!;
        expect(previewEvent).toMatchObject({ itemId: (started as { itemId: string }).itemId });
        expect(harness.events).toContainEqual(expect.objectContaining({ type: "item.completed" }));
        harness.notify("turn/started", { threadId: "provider-thread", turn: { id: "turn-2" } });
        harness.notify("item/completed", {
          threadId: "provider-thread",
          item: { id: "reply", type: "agentMessage", text: "still working" },
        });
        harness.notify("turn/completed", {
          threadId: "provider-thread",
          turn: { id: "turn-2", status: "completed" },
        });
        const onOverflow = vi.fn<() => void>();
        const emit = vi.fn<() => void>();
        const buffer = new RuntimeEventBuffer(emit, { onOverflow });
        for (const event of harness.events) buffer.append(event.threadId, event);
        buffer.flush();
        expect(onOverflow).not.toHaveBeenCalled();
        expect(buffer.hasPending()).toBe(false);
        expect(harness.events).toContainEqual(
          expect.objectContaining({
            type: "turn.completed",
            turnId: "turn-2",
            state: "completed",
          }),
        );
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  );

  it("settles an unavailable generated image once without retrying its missing saved file", async () => {
    const harness = setupCodexStructuredSession();
    const item = { id: "missing-generated", type: "imageGeneration", fileId: "file-missing" };
    harness.notify("item/started", { threadId: "provider-thread", item });
    harness.notify("item/completed", {
      threadId: "provider-thread",
      item: {
        ...item,
        status: "completed",
        savedPath: join(tmpdir(), `${randomBytes(8).toString("hex")}.png`),
      },
    });
    await vi.waitFor(() =>
      expect(harness.events.filter((event) => event.type === "item.completed")).toHaveLength(1),
    );
    expect(harness.events.at(-1)).toMatchObject({
      type: "item.completed",
      payload: { status: "success", result: { fileId: "file-missing" } },
    });
    expect(
      (harness.events.at(-1) as { payload: { images?: string[] } }).payload.images,
    ).toBeUndefined();
  });

  it("does not read images from ordinary tool completion paths", () => {
    const harness = setupCodexStructuredSession();
    const events: RuntimeEvent[] = [
      {
        type: "item.started",
        threadId: "local-thread",
        itemId: "ordinary",
        itemType: "mcp_tool_call",
      },
      {
        type: "item.completed",
        threadId: "local-thread",
        itemId: "ordinary",
        payload: { status: "success", result: { savedPath: "C:\\fixture\\image.png" } },
      },
    ];
    (
      harness.session as unknown as { emitRuntimeEvents(events: RuntimeEvent[]): void }
    ).emitRuntimeEvents(events);
    expect(harness.events).toEqual(events);
  });

  it("does not embed oversized files when the mapper is used without a session", async () => {
    const dir = await mkdtemp(join(tmpdir(), "poracode-codex-image-bound-"));
    try {
      const path = join(dir, "large.png");
      await writeFile(path, Buffer.alloc(9 * 1024 * 1024));
      const events = mapCodexNotification(
        "item/completed",
        {
          item: { id: "image", type: "imageView", path },
        },
        createCodexMapperState("thread"),
      );
      expect(events.at(-1)).toMatchObject({
        type: "item.completed",
        payload: { status: "success" },
      });
      expect(events.every((event) => estimateRuntimeEventBytes(event) < 1024 * 1024)).toBe(true);
      expect(await readCodexImageViewPreview(path)).toBeUndefined();
      expect(await readCodexImageViewPreview(join(dir, "missing.png"))).toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("delivers an image over 512 KiB that fits the event budget as its original bytes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "poracode-codex-original-image-"));
    try {
      const path = join(dir, "composite.png");
      const width = 2400;
      const height = 1500;
      const source = await createGradientPng(width, height);
      expect(source.length).toBeGreaterThan(512 * 1024);
      expect(source.length).toBeLessThanOrEqual(TRANSCRIPT_IMAGE_EVENT_BUDGET_BYTES);
      await writeFile(path, source);

      const image = await readCodexImageViewPreview(path);
      expect(image).toMatch(/^data:image\/png;base64,/);
      const delivered = Buffer.from(image!.split(",")[1]!, "base64");
      expect(delivered.equals(source)).toBe(true);
      expect(await sharp(delivered).metadata()).toMatchObject({ width, height });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("keeps a completion that already carries a lot of text inside the single-event bound", async () => {
    const dir = await mkdtemp(join(tmpdir(), "poracode-codex-shared-event-"));
    try {
      const path = join(dir, "generated.png");
      // About 3 MB of incompressible pixels: within the plain image budget, so
      // forwarding it as-is would push the completion past the event bound.
      const source = await sharp(randomBytes(1000 * 1000 * 3), {
        raw: { width: 1000, height: 1000, channels: 3 },
      })
        .png({ compressionLevel: 0 })
        .toBuffer();
      expect(source.length).toBeGreaterThan(2_900_000);
      expect(source.length).toBeLessThanOrEqual(TRANSCRIPT_IMAGE_EVENT_BUDGET_BYTES);
      await writeFile(path, source);
      // The mapper carries the text in both `args` and `result`.
      const revisedPrompt = "p".repeat(2_500_000);
      expect(
        estimateRuntimeEventBytes({
          type: "item.completed",
          threadId: "local-thread",
          itemId: "image",
          payload: {
            status: "success",
            args: { revisedPrompt },
            result: { revisedPrompt },
            images: [`data:image/png;base64,${source.toString("base64")}`],
          },
        }),
      ).toBeGreaterThan(RUNTIME_EVENT_MAX_SINGLE_EVENT_BYTES);

      const harness = setupCodexStructuredSession();
      const item = { id: "image", type: "imageGeneration", fileId: "file-generated" };
      harness.notify("item/started", { threadId: "provider-thread", item });
      harness.notify("item/completed", {
        threadId: "provider-thread",
        item: { ...item, savedPath: path, revisedPrompt, status: "completed" },
      });
      await vi.waitFor(
        () =>
          expect(
            harness.events.some(
              (event) =>
                event.type === "item.completed" &&
                (event.payload as { images?: unknown }).images !== undefined,
            ),
          ).toBe(true),
        { timeout: 10_000 },
      );
      const completed = harness.events.find((event) => event.type === "item.completed")!;
      const payload = completed.payload as {
        images: string[];
        result?: { revisedPrompt?: string };
      };
      expect(payload.result?.revisedPrompt).toHaveLength(revisedPrompt.length);
      expect(payload.images[0]).toMatch(/^data:image\/webp;base64,/);
      expect(estimateRuntimeEventBytes(completed)).toBeLessThanOrEqual(
        RUNTIME_EVENT_MAX_SINGLE_EVENT_BYTES,
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it("skips reading the file when the completion leaves no room for an image", async () => {
    const dir = await mkdtemp(join(tmpdir(), "poracode-codex-no-room-"));
    try {
      const path = join(dir, "composite.png");
      await writeFile(path, await createGradientPng(2400, 1500));
      expect(await readCodexImageViewPreview(path, undefined, 0)).toBeUndefined();
      expect(await readCodexImageViewPreview(path, undefined, 64 * 1024)).toMatch(
        /^data:image\/webp;base64,/,
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("snapshots reused image paths and admits unopened child previews in lifecycle order", async () => {
    const dir = await mkdtemp(join(tmpdir(), "poracode-codex-child-image-"));
    try {
      const path = join(dir, "display.png");
      // Stored (uncompressed) and above the event budget, so the preview is a
      // small WebP re-encode of a solid colour rather than the original bytes.
      const source = await sharp({
        create: {
          width: 1200,
          height: 1200,
          channels: 3,
          background: "red",
        },
      })
        .png({ compressionLevel: 0 })
        .toBuffer();
      expect(source.length).toBeGreaterThan(TRANSCRIPT_IMAGE_EVENT_BUDGET_BYTES);
      await writeFile(path, source);
      const harness = setupCodexStructuredSession();
      const emit = (
        harness.session as unknown as {
          emitRuntimeEvents(events: RuntimeEvent[]): void;
        }
      ).emitRuntimeEvents.bind(harness.session);
      emit([
        { type: "item.started", threadId: "local-thread", itemId: "parent", itemType: "tool_call" },
        {
          type: "item.started",
          threadId: "local-thread",
          itemId: "image",
          itemType: "image_view",
          parentItemId: "parent",
          payload: { args: { path } },
        },
        {
          type: "item.completed",
          threadId: "local-thread",
          itemId: "image",
          payload: { status: "success" },
        },
      ]);
      // The source can disappear immediately after the tool returns.
      await rm(path);
      await vi.waitFor(() =>
        expect(harness.events.some((event) => event.type === "item.completed")).toBe(true),
      );
      const completed = harness.events.find((event) => event.type === "item.completed")!;
      const image = (completed as { payload: { images: string[] } }).payload.images[0]!;
      const pixel = await sharp(Buffer.from(image.split(",")[1]!, "base64"))
        .resize(1, 1)
        .raw()
        .toBuffer();
      expect(pixel[0]).toBeGreaterThan(240);
      expect(pixel[1]).toBeLessThan(10);
      const published: SupervisorEvent[] = [];
      const router = new RuntimeEventRouter((event) => {
        published.push(event);
      });
      for (const event of harness.events) router.append(event.threadId, event);
      router.flush();
      // A small child preview must stay behind its unopened overlay's start.
      expect(JSON.stringify(published)).not.toContain("data:image/webp");
      router.append("local-thread", {
        type: "item.completed",
        threadId: "local-thread",
        itemId: "parent",
      });
      router.flush();
      expect(JSON.stringify(published)).toContain("data:image/webp");
      expect(
        JSON.stringify(published).indexOf('"itemId":"image","itemType":"image_view"'),
      ).toBeLessThan(JSON.stringify(published).indexOf("data:image/webp"));

      await writeFile(path, source);
      const previews = [
        readCodexImageViewPreview(path),
        readCodexImageViewPreview(path),
        readCodexImageViewPreview(path),
      ];
      const results = await Promise.all(previews);
      expect(results[0]).toMatch(/^data:image\/webp;base64,/);
      expect(results[1]).toMatch(/^data:image\/webp;base64,/);
      expect(results[2]).toBeUndefined();
      const disposed = setupCodexStructuredSession();
      const item = { id: "disposed-image", type: "imageView", path };
      disposed.notify("item/completed", { threadId: "provider-thread", item });
      (disposed.session as unknown as { isDisposed: boolean }).isDisposed = true;
      // Await the decoder independently to let its earlier queued work settle.
      await readCodexImageViewPreview(path);
      expect(disposed.events.some((event) => event.type === "item.completed")).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("skips decoding inline previews when imageView targets a Poracode user attachment", async () => {
    const dir = await mkdtemp(join(tmpdir(), "poracode-codex-att-"));
    try {
      const attachmentDir = join(dir, ".poracode-nightly.host-v1", "attachments", "draft-1");
      await mkdir(attachmentDir, { recursive: true });
      const path = join(attachmentDir, "Image 1.png");
      await writeFile(
        path,
        await sharp({
          create: { width: 16, height: 16, channels: 3, background: { r: 120, g: 40, b: 200 } },
        })
          .png()
          .toBuffer(),
      );

      const harness = setupCodexStructuredSession();
      const item = { id: "att-image", type: "imageView", path };
      harness.notify("item/started", { threadId: "provider-thread", item });
      harness.notify("item/completed", { threadId: "provider-thread", item });
      await new Promise<void>((resolve) => setTimeout(resolve, 25));

      const completed = harness.events.find((event) => event.type === "item.completed") as
        | { payload?: Record<string, unknown> }
        | undefined;
      expect(completed).toBeDefined();
      expect(completed?.payload?.images).toBeUndefined();
      expect(
        harness.events.some(
          (event) =>
            "payload" in event &&
            Array.isArray((event.payload as { images?: unknown })?.images) &&
            ((event.payload as { images?: unknown[] }).images?.length ?? 0) > 0,
        ),
      ).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
