// @vitest-environment node

import { encodePortableCrossHostThreadReference } from "@/shared/contracts/appCrossHostThreadRead";

import { describe, expect, it, vi } from "vitest";
import type { Thread } from "@/shared/contracts";
import type { PersistedRuntimePage } from "@/shared/ipc/schemas";
import type { AppControlsToolContext } from "./types";
import { deviceThreadProof, verifyDeviceThreadProof } from "@/shared/deviceWorkspaceAgentProof";

const { getConversationPage } = vi.hoisted(() => ({
  getConversationPage:
    vi.fn<
      (threadId: string, before: number | undefined, limit: number) => Promise<PersistedRuntimePage>
    >(),
}));

vi.mock("../../../db", () => ({
  dbGetThreadConversationItemsPage: getConversationPage,
}));

import { threadTools } from "./threads";

describe("read_thread", () => {
  it("delegates a valid foreign reference after local lookup and preserves its read options", async () => {
    const result = {
      threadId: foreignThreadReference(),
      messageCount: 1,
      nextCursor: 8,
      items: [{ itemId: "u1", role: "user", type: "user_message", state: "completed", text: "hi" }],
    } as const;
    const getThread = vi.fn<(id: string) => Thread | null>((id) =>
      id === "caller" ? ({ id } as Thread) : null,
    );
    const readCrossHostThread = vi.fn<() => Promise<typeof result>>(async () => result);
    const authorizeAgent = vi.fn<(id: string, proof: string | undefined) => void>();
    const hasCrossHostThreadReadGrant = vi.fn<(caller: string, ref: string) => boolean>(() => true);
    const ctx = {
      getThread,
      readCrossHostThread,
      hasCrossHostThreadReadGrant,
      identity: { threadId: "caller", deviceProof: "proof" },
      deviceWorkspace: { authorizeAgent },
    } as unknown as AppControlsToolContext;
    await expect(
      threadTools.handlers.read_thread!(
        { threadId: result.threadId, limit: 2, before: 20, maxChars: 500 },
        ctx,
      ),
    ).resolves.toEqual(result);
    expect(readCrossHostThread).toHaveBeenCalledExactlyOnceWith(
      {
        version: 1,
        threadId: result.threadId,
        limit: 2,
        before: 20,
        maxChars: 500,
      },
      "caller",
      undefined,
    );
    // Before the permission lookup, after it resolves, and after mediation.
    expect(authorizeAgent).toHaveBeenCalledTimes(3);
    expect(authorizeAgent).toHaveBeenCalledWith("caller", "proof");
    expect(hasCrossHostThreadReadGrant).toHaveBeenCalledTimes(2);
  });

  it.each([undefined, "wrong"])("rejects absent or forged caller proof %s", async (proof) => {
    const readCrossHostThread = vi.fn<NonNullable<AppControlsToolContext["readCrossHostThread"]>>();
    const ctx = {
      getThread: (id: string) => (id === "caller" ? ({ id } as Thread) : null),
      identity: { threadId: "caller", deviceProof: proof },
      deviceWorkspace: {
        authorizeAgent: (_id: string, value: string | undefined) => {
          if (value !== "valid") throw new Error("denied");
        },
      },
      hasCrossHostThreadReadGrant: () => true,
      readCrossHostThread,
    } as unknown as AppControlsToolContext;
    await expect(
      threadTools.handlers.read_thread!({ threadId: foreignThreadReference() }, ctx),
    ).rejects.toThrow("denied");
    expect(readCrossHostThread).not.toHaveBeenCalled();
  });

  it("rejects another receiving thread's otherwise valid proof", async () => {
    const readCrossHostThread = vi.fn<NonNullable<AppControlsToolContext["readCrossHostThread"]>>();
    const ctx = {
      getThread: (id: string) => (id === "caller" ? ({ id } as Thread) : null),
      identity: { threadId: "caller", deviceProof: deviceThreadProof("key", "other") },
      deviceWorkspace: {
        authorizeAgent: (id: string, value: string | undefined) => {
          if (!verifyDeviceThreadProof("key", id, value)) throw new Error("denied");
        },
      },
      hasCrossHostThreadReadGrant: () => true,
      readCrossHostThread,
    } as unknown as AppControlsToolContext;
    await expect(
      threadTools.handlers.read_thread!({ threadId: foreignThreadReference() }, ctx),
    ).rejects.toThrow("denied");
    expect(readCrossHostThread).not.toHaveBeenCalled();
  });

  it("refuses a caller retired during the native permission read", async () => {
    let active = true;
    const readCrossHostThread = vi.fn<NonNullable<AppControlsToolContext["readCrossHostThread"]>>();
    const ctx = {
      identity: { threadId: "caller", deviceProof: "proof" },
      getThread: (id: string) => (active && id === "caller" ? ({ id } as Thread) : null),
      deviceWorkspace: { authorizeAgent: () => {} },
      hasCrossHostThreadReadGrant: async () => {
        active = false;
        return true;
      },
      readCrossHostThread,
    } as unknown as AppControlsToolContext;
    await expect(
      threadTools.handlers.read_thread!({ threadId: foreignThreadReference() }, ctx),
    ).rejects.toThrow("unavailable");
    expect(readCrossHostThread).not.toHaveBeenCalled();
  });
  it("requires the exact caller/reference grant and rechecks it after mediation", async () => {
    let allowed = true;
    const ctx = {
      getThread: (id: string) => (id === "caller" ? ({ id } as Thread) : null),
      identity: { threadId: "caller", deviceProof: "valid" },
      deviceWorkspace: { authorizeAgent: () => {} },
      hasCrossHostThreadReadGrant: (caller: string, ref: string) =>
        allowed && caller === "caller" && ref === foreignThreadReference(),
      readCrossHostThread: async () => {
        allowed = false;
        return { threadId: foreignThreadReference(), messageCount: 0, items: [] };
      },
    } as unknown as AppControlsToolContext;
    await expect(
      threadTools.handlers.read_thread!({ threadId: foreignThreadReference("other") }, ctx),
    ).rejects.toThrow("not been granted");
    await expect(
      threadTools.handlers.read_thread!({ threadId: foreignThreadReference() }, ctx),
    ).rejects.toThrow("not been granted");
  });

  it("waits for pending admission and rechecks the grant before mediating", async () => {
    let active = false;
    let admit!: () => void;
    const pending = new Promise<boolean>((resolve) => {
      admit = () => {
        active = true;
        resolve(true);
      };
    });
    const readCrossHostThread = vi.fn<NonNullable<AppControlsToolContext["readCrossHostThread"]>>(
      async ({ threadId }) => ({ threadId, messageCount: 0, items: [] }),
    );
    const ctx = {
      getThread: (id: string) => (id === "caller" ? ({ id } as Thread) : null),
      identity: { threadId: "caller", deviceProof: "valid" },
      deviceWorkspace: { authorizeAgent: () => {} },
      hasCrossHostThreadReadGrant: () => active,
      waitForCrossHostThreadReadGrant: () => pending,
      readCrossHostThread,
    } as unknown as AppControlsToolContext;
    const result = threadTools.handlers.read_thread!({ threadId: foreignThreadReference() }, ctx);
    expect(readCrossHostThread).not.toHaveBeenCalled();
    admit();
    await expect(result).resolves.toMatchObject({ messageCount: 0 });
    expect(readCrossHostThread).toHaveBeenCalledOnce();
  });

  it("prefers a local row even when its id resembles a foreign reference", async () => {
    getConversationPage.mockResolvedValue({ items: [], nextCursor: null });
    const readCrossHostThread = vi.fn<NonNullable<AppControlsToolContext["readCrossHostThread"]>>();
    const threadId = foreignThreadReference("local");
    const ctx = {
      getThread: () => ({ id: threadId }) as Thread,
      readCrossHostThread,
    } as unknown as AppControlsToolContext;
    await expect(threadTools.handlers.read_thread!({ threadId }, ctx)).resolves.toMatchObject({
      threadId,
      messageCount: 0,
    });
    expect(getConversationPage).toHaveBeenCalledWith(threadId, undefined, 30);
    expect(readCrossHostThread).not.toHaveBeenCalled();
  });

  it.each(["remote:", "remote::thread:item", "remote:host:thread:", "remote:host:project:item"])(
    "does not mediate malformed projected id %s",
    async (threadId) => {
      const readCrossHostThread =
        vi.fn<NonNullable<AppControlsToolContext["readCrossHostThread"]>>();
      const ctx = {
        getThread: () => null,
        readCrossHostThread,
      } as unknown as AppControlsToolContext;
      await expect(threadTools.handlers.read_thread!({ threadId }, ctx)).rejects.toThrow(
        "Thread not found",
      );
      expect(readCrossHostThread).not.toHaveBeenCalled();
    },
  );

  it("continues to read local threads on the owning host when mediation exists", async () => {
    getConversationPage.mockResolvedValue({ items: [], nextCursor: null });
    const readCrossHostThread = vi.fn<NonNullable<AppControlsToolContext["readCrossHostThread"]>>();
    const ctx = {
      getThread: () => ({ id: "local" }) as Thread,
      readCrossHostThread,
    } as unknown as AppControlsToolContext;
    await expect(
      threadTools.handlers.read_thread!({ threadId: "local" }, ctx),
    ).resolves.toMatchObject({
      threadId: "local",
      messageCount: 0,
    });
    expect(readCrossHostThread).not.toHaveBeenCalled();
    expect(getConversationPage).toHaveBeenCalledWith("local", undefined, 30);
  });
  it.each(["user_message", "assistant_message"] as const)(
    "preserves a named image's readable path in %s history",
    async (type) => {
      const path = "/app/attachments/source/image.png";
      getConversationPage.mockResolvedValue({
        nextCursor: null,
        items: [
          {
            id: "image",
            type,
            state: "completed",
            streams: {},
            payload: {
              content: [
                {
                  kind: "image",
                  mimeType: "image/png",
                  dataUrl: "data:image/png;base64,eA==",
                  name: "image.png",
                  path,
                },
                { kind: "text", text: "Name both colors." },
              ],
            },
          },
        ],
      });
      const ctx = {
        getThread: () => ({ id: "source" }) as Thread,
      } as unknown as AppControlsToolContext;
      const result = (await threadTools.handlers.read_thread!({ threadId: "source" }, ctx)) as {
        items: Array<{ text: string }>;
      };
      expect(result.items[0]?.text).toContain(`[image: ${path}]`);
      expect(result.items[0]?.text).toContain("Name both colors.");
    },
  );

  it("returns canonical user prompt content and bounded assistant text", async () => {
    getConversationPage.mockResolvedValue({
      nextCursor: 12,
      items: [
        {
          id: "user-1",
          type: "user_message",
          state: "completed",
          payload: {
            content: [
              { kind: "text", text: "Compare " },
              { kind: "thread", threadId: "source", title: "Source" },
            ],
          },
          streams: {},
        },
        {
          id: "assistant-1",
          type: "assistant_message",
          state: "completed",
          streams: { assistant_text: "x".repeat(2_001) },
        },
      ],
    });
    const ctx = {
      getThread: (threadId: string) =>
        threadId === "source" ? ({ id: threadId } as Thread) : null,
    } as AppControlsToolContext;

    await expect(
      threadTools.handlers.read_thread!({ threadId: "source", limit: 2 }, ctx),
    ).resolves.toEqual({
      threadId: "source",
      messageCount: 2,
      nextCursor: 12,
      items: [
        {
          itemId: "user-1",
          role: "user",
          type: "user_message",
          state: "completed",
          text: "Compare @Source",
        },
        {
          itemId: "assistant-1",
          role: "assistant",
          type: "assistant_message",
          state: "completed",
          text: `${"x".repeat(2_000)}…`,
          truncated: true,
        },
      ],
    });
    expect(getConversationPage).toHaveBeenCalledWith("source", undefined, 2);
  });

  it("allows a caller to opt into a larger per-message result", async () => {
    getConversationPage.mockResolvedValue({
      nextCursor: null,
      items: [
        {
          id: "assistant-1",
          type: "assistant_message",
          state: "completed",
          streams: { assistant_text: "x".repeat(3_000) },
        },
      ],
    });
    const ctx = {
      getThread: () => ({ id: "source" }) as Thread,
    } as unknown as AppControlsToolContext;

    const result = (await threadTools.handlers.read_thread!(
      { threadId: "source", maxChars: 4_000 },
      ctx,
    )) as { items: Array<{ text: string; truncated?: true }> };
    expect(result.items[0]).toEqual({
      itemId: "assistant-1",
      role: "assistant",
      type: "assistant_message",
      state: "completed",
      text: "x".repeat(3_000),
    });
  });

  it("returns display text, not streamed text a display hook replaced or suppressed", async () => {
    getConversationPage.mockResolvedValue({
      nextCursor: null,
      items: [
        {
          id: "rewritten",
          type: "assistant_message",
          state: "completed",
          payload: {
            content: [{ kind: "text", text: "Rewritten for display" }],
            displayAuthoritative: true,
          },
          streams: { assistant_text: "Original streamed text" },
        },
        {
          id: "suppressed",
          type: "assistant_message",
          state: "completed",
          payload: { content: [{ kind: "text", text: "" }], displayAuthoritative: true },
          streams: { assistant_text: "Suppressed secret" },
        },
      ],
    });
    const ctx = {
      getThread: () => ({ id: "source" }) as Thread,
    } as unknown as AppControlsToolContext;

    const result = (await threadTools.handlers.read_thread!({ threadId: "source" }, ctx)) as {
      items: Array<{ text?: string }>;
    };
    expect(result.items[0]!.text).toBe("Rewritten for display");
    expect(result.items[1]!.text).toBeUndefined();
  });

  it("keeps assistant image markers when display text is rewritten or suppressed", async () => {
    getConversationPage.mockResolvedValue({
      nextCursor: null,
      items: [
        {
          id: "rewritten",
          type: "assistant_message",
          state: "completed",
          payload: {
            content: [
              { kind: "text", text: "Rewritten" },
              {
                kind: "image",
                mimeType: "image/png",
                dataUrl: "data:image/png;base64,eA==",
                name: "result.png",
              },
            ],
            displayAuthoritative: true,
          },
          streams: { assistant_text: "Original" },
        },
        {
          id: "suppressed",
          type: "assistant_message",
          state: "completed",
          payload: {
            content: [
              { kind: "text", text: "" },
              {
                kind: "image",
                mimeType: "image/png",
                dataUrl: "data:image/png;base64,eA==",
                name: "kept.png",
              },
            ],
            displayAuthoritative: true,
          },
          streams: { assistant_text: "Suppressed secret" },
        },
      ],
    });
    const ctx = {
      getThread: () => ({ id: "source" }) as Thread,
    } as unknown as AppControlsToolContext;

    const result = (await threadTools.handlers.read_thread!({ threadId: "source" }, ctx)) as {
      items: Array<{ text?: string }>;
    };
    expect(result.items[0]!.text).toBe("Rewritten\n[image: result.png]");
    expect(result.items[1]!.text).toBe("[image: kept.png]");
  });
});

function foreignThreadReference(sourceThreadId = "source", sourceHostId = "mac"): string {
  return encodePortableCrossHostThreadReference({
    sourceHostId,
    sourceThreadId,
    grantId: "5704a46b-a965-44fe-983e-e00a0d2288b0",
  });
}
