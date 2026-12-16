import { readDatabaseAsync } from "@/host/db/asyncReads";
import {
  presentRuntimeCommand,
  presentRuntimeMcpTool,
  presentRuntimeWorkflow,
  presentRuntimeWorkflowView,
  presentRuntimeToolBody,
} from "./runtimeItemPresentationProjection";
import {
  runtimeItemPresentationRequestSchema,
  runtimeItemPresentationResponseSchema,
  type RuntimeItemPresentationEntry,
  type RuntimeToolPresentationEntry,
  type RuntimeWorkflowPresentationEntry,
  type RuntimeWorkflowViewEntry,
  type RuntimeToolBodyEntry,
} from "@/shared/contracts/runtimeItemPresentation";
import { RemoteHttpError } from "../auth";
import {
  beginRuntimeFence,
  flushHistoryFenceOrThrow,
  mapHistoryPersistenceRefusal,
} from "./historyReadFence";
import { readRuntimeFenceAsync } from "@/host/db/runtimePersistenceRuntime";
import { readRuntimeHistoryNoticeForRead } from "./runtimeHistoryNoticeGate";
import { parseHistoryReadNegotiation } from "./historyReadNegotiation";
import { measureCatalogBody, catalogSizesFit } from "./catalogPageBudget";
import { readJsonBody } from "./requestBody";
import { requirePathParam, type HttpRouteCall } from "./httpRouteHandlers.shared";
import { writeBoundedHistoryResponse } from "./historyReadHandlers";

export async function handleRuntimeItemPresentations(call: HttpRouteCall): Promise<void> {
  const request = runtimeItemPresentationRequestSchema.parse(await readJsonBody(call.req));
  if (new Set(request.items.map((item) => item.itemId)).size !== request.items.length)
    throw new RemoteHttpError(
      "invalid_presentation_request",
      "Presentation item ids must be distinct.",
      400,
    );
  await writeBoundedHistoryResponse(call, async () => {
    const threadId = requirePathParam(call.params, "threadId");
    if (!(await readDatabaseAsync("thread", [threadId])))
      throw new RemoteHttpError("thread_not_found", "Thread not found.", 404);
    const url = new URL(call.url);
    url.searchParams.set("reads", "bounded-v1");
    const negotiation = parseHistoryReadNegotiation(url);
    if (!negotiation.noticesDeclared)
      throw new RemoteHttpError(
        "invalid_notices_capability",
        "Item presentations require notices=v1.",
        400,
      );
    const fence = beginRuntimeFence(threadId);
    await flushHistoryFenceOrThrow(threadId, fence);
    try {
      return await readRuntimeFenceAsync(fence, async () => {
        readRuntimeHistoryNoticeForRead(call.ctx, threadId, negotiation.noticesDeclared);
        const sources = await readDatabaseAsync("presentationSources", [
          threadId,
          request.items.map((item) => item.itemId),
          request.version === 1,
        ]);
        if (sources.length !== request.items.length)
          throw new Error("Incomplete native presentation batch.");
        const items = request.items.map(
          (
            { itemId, inputDigest },
            index,
          ):
            | RuntimeItemPresentationEntry
            | RuntimeToolPresentationEntry
            | RuntimeWorkflowPresentationEntry
            | RuntimeWorkflowViewEntry
            | RuntimeToolBodyEntry => {
            const source = sources[index]!;
            if (source.status === "unavailable") return { ...source, itemId };
            return (
              request.version === 1
                ? presentRuntimeCommand
                : request.version === 2
                  ? presentRuntimeMcpTool
                  : request.version === 3
                    ? presentRuntimeWorkflow
                    : request.version === 4
                      ? presentRuntimeWorkflowView
                      : presentRuntimeToolBody
            )(itemId, source.type, source.state, source.payload, inputDigest);
          },
        );
        const body = JSON.stringify(
          runtimeItemPresentationResponseSchema.parse({ version: request.version, items }),
        );
        if (!catalogSizesFit(measureCatalogBody(body), negotiation.caps))
          throw new RemoteHttpError(
            "presentation_too_large",
            "Presentation exceeds the negotiated response budget.",
            413,
          );
        return body;
      });
    } catch (error) {
      throw mapHistoryPersistenceRefusal(error);
    }
  });
}
