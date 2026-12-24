import type { Thread } from "@/shared/contracts";
import { materializeDraftSegments } from "@/renderer/actions/clientDraftSubmission";
import { readBridge } from "@/renderer/bridge";
import { attachmentPromptSegments } from "@/shared/canvasAreaPrompt";
import type { ComposerImage } from "@/renderer/components/composer/composerImageTargets";
import { flattenSegments } from "@/renderer/components/composer/serializeMentions";
import {
  queueClientDraftAssetReclamation,
  retainClientDraftAsset,
  stageClientDraftAsset,
} from "@/renderer/state/composerDrafts/clientDraftDatabase";

/** Types canvas areas into a CLI thread's terminal, without submitting them. */
export async function stageCanvasAreasInTerminal(
  thread: Thread,
  images: readonly ComposerImage[],
): Promise<void> {
  const assets = images.map((image, index) => {
    // CLIs end an `@path` at a space, which a page title or a "(2)" would add.
    const extension = image.file.type === "image/jpeg" ? "jpg" : "png";
    const asset = stageClientDraftAsset(image.file, `canvas-area-${index + 1}.${extension}`);
    return { image, asset, release: retainClientDraftAsset(asset.path) };
  });
  try {
    await Promise.all(assets.map(({ asset }) => asset.saved));
    const segments = await materializeDraftSegments(
      thread,
      attachmentPromptSegments(
        assets.map(({ image, asset }) => ({
          segment: { kind: "attachment", path: asset.path, mimeType: image.file.type },
          isImage: true,
          prompt: image.prompt,
          sourceUrl: image.sourceUrl,
        })),
        [],
      ),
      `canvas-${crypto.randomUUID()}`,
    );
    await readBridge().stageThreadInput({
      threadId: thread.id,
      prompt: flattenSegments(segments),
      segments,
    });
  } finally {
    for (const { release } of assets) release();
    queueClientDraftAssetReclamation(assets.map(({ asset }) => asset.path));
  }
}
