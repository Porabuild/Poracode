import "@/renderer/testUtils/clientDraftDatabase";
import { IDBObjectStore } from "fake-indexeddb";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Project } from "@/shared/contracts";
import { RemoteClientError } from "@/shared/remote/clientErrors";
import { composerDraftStorage } from "@/renderer/state/composerDraftStorage";
import {
  stageClientDraftAsset,
  listClientSubmissions,
  readClientSubmission,
  claimClientSubmission,
  updateClientSubmission,
  resolveClientDraftAssetPreview,
} from "@/renderer/state/composerDrafts/clientDraftDatabase";
import {
  getRemoteBridgeImageReadiness,
  setRemoteBridgeClient,
} from "@/renderer/browser/remoteBridge";
import { useRemoteServersStore } from "@/renderer/state/remoteServersStore";
import type { RemoteDesktopClient } from "@/shared/remote/client";
import {
  preserveDraftSubmission,
  materializeDraftSegments,
  dispatchDraftSubmission,
  acceptDraftSubmission,
  retireFailedDraftSubmission,
} from "./clientDraftSubmission";

const fixture = vi.hoisted(() => ({
  owner: null as {
    kind?: "managed" | "paired";
    connectionKey?: string;
    isCurrent(): boolean;
    withClient(run: (client: unknown) => Promise<unknown>): Promise<unknown>;
  } | null,
  save: vi.fn<(...args: unknown[]) => Promise<string>>(),
  draftImportToken: null as string | null,
}));
vi.mock("@/renderer/bridge", () => ({ readBridge: () => ({ saveClipboardImage: fixture.save }) }));
vi.mock("@/renderer/clientRuntime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/renderer/clientRuntime")>()),
  readElectronHostBridge: () =>
    fixture.draftImportToken !== null
      ? ({ getClientDraftImportToken: async () => fixture.draftImportToken! } as never)
      : null,
}));
vi.mock("@/renderer/state/entityHost", () => ({
  entityHost: () => fixture.owner,
  hostHandle: () => fixture.owner,
  isSameHost: () => true,
}));

const project: Project = {
  id: "p",
  name: "Project",
  location: { kind: "posix", path: "/repo" },
  createdAt: "2026-11-01",
};
const content = (text: string) => ({
  segments: [{ kind: "text" as const, content: text }],
  attachments: [],
});
function preserve(text = "submitted", configuration = {}) {
  const draft = content(text);
  return preserveDraftSubmission({
    kind: "project",
    ownerId: "p",
    target: project,
    content: draft,
    segments: draft.segments,
    intent: "launch",
    configuration,
  });
}
function withStubbedObjectUrls(
  urlPrefix: string,
  run: (createObjectURL: ReturnType<typeof vi.fn<(source: Blob) => string>>) => Promise<void>,
) {
  let count = 0;
  const createObjectURL = vi.fn<(source: Blob) => string>(() => `${urlPrefix}${++count}`);
  const revokeObjectURL = vi.fn<(url: string) => void>();
  const prevCreate = Object.getOwnPropertyDescriptor(URL, "createObjectURL");
  const prevRevoke = Object.getOwnPropertyDescriptor(URL, "revokeObjectURL");
  Object.assign(URL, { createObjectURL, revokeObjectURL });
  return run(createObjectURL).finally(() => {
    if (prevCreate) Object.defineProperty(URL, "createObjectURL", prevCreate);
    else Reflect.deleteProperty(URL, "createObjectURL");
    if (prevRevoke) Object.defineProperty(URL, "revokeObjectURL", prevRevoke);
    else Reflect.deleteProperty(URL, "revokeObjectURL");
  });
}

beforeEach(() => {
  fixture.owner = null;
  fixture.draftImportToken = null;
  fixture.save.mockReset().mockResolvedValue("/host/submitted.png");
});

describe("explicit draft submission", () => {
  it("uploads client bytes once at submission, preserving MIME and the original snapshot", async () => {
    const bytes = new Uint8Array([1, 255, 3]);
    const asset = stageClientDraftAsset(new Blob([bytes], { type: "image/png" }), "Image 1.png");
    await asset.saved;
    const attachment = {
      id: "image",
      path: asset.path,
      name: "Image 1.png",
      isImage: true,
      mimeType: "image/png",
    };
    const segments = [{ kind: "attachment" as const, path: asset.path, mimeType: "image/png" }];
    const submission = await preserveDraftSubmission({
      kind: "project",
      ownerId: "p",
      target: project,
      content: { segments: [], attachments: [attachment] },
      segments: [...segments, ...segments],
      intent: "launch",
      configuration: {},
    });
    expect(fixture.save).not.toHaveBeenCalled();
    expect(await readClientSubmission(submission.id)).toMatchObject({
      state: "prepared",
      assets: [asset.path],
    });
    expect(await materializeDraftSegments(project, submission.segments, "new-thread")).toEqual([
      { kind: "attachment", path: "/host/submitted.png", mimeType: "image/png" },
      { kind: "attachment", path: "/host/submitted.png", mimeType: "image/png" },
    ]);
    expect(fixture.save).toHaveBeenCalledExactlyOnceWith({
      threadId: "new-thread",
      data: bytes,
      extension: "png",
    });
    expect(submission.checkpoint.content.attachments[0]?.path).toBe(asset.path);
  });

  it("uploads distinct attachments three at a time and keeps segment order", async () => {
    const names = ["a", "b", "c", "d", "e"];
    const assets = names.map((name) =>
      stageClientDraftAsset(new Blob([name], { type: "image/png" }), `${name}.png`),
    );
    await Promise.all(assets.map((asset) => asset.saved));
    const resolvers = new Map<string, (path: string) => void>();
    let inFlight = 0;
    let peak = 0;
    fixture.save.mockImplementation((request) => {
      const { extension } = request as { extension: string };
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      return new Promise<string>((resolve) => {
        resolvers.set(String(fixture.save.mock.calls.length), (path) => {
          inFlight -= 1;
          resolve(`${path}.${extension}`);
        });
      });
    });
    const segments = [...assets, assets[0]!].map((asset) => ({
      kind: "attachment" as const,
      path: asset.path,
      mimeType: "image/png",
    }));

    const result = materializeDraftSegments(project, segments, "new-thread");
    await vi.waitFor(() => expect(fixture.save).toHaveBeenCalledTimes(3));
    expect(peak).toBe(3);

    // Finish out of order: later uploads must not reorder the output.
    resolvers.get("3")!("/host/c");
    await vi.waitFor(() => expect(fixture.save).toHaveBeenCalledTimes(4));
    resolvers.get("1")!("/host/a");
    await vi.waitFor(() => expect(fixture.save).toHaveBeenCalledTimes(5));
    resolvers.get("2")!("/host/b");
    resolvers.get("4")!("/host/d");
    resolvers.get("5")!("/host/e");

    const paths = (await result).map((segment) => (segment as { path: string }).path);
    expect(paths).toEqual([
      "/host/a.png",
      "/host/b.png",
      "/host/c.png",
      "/host/d.png",
      "/host/e.png",
      "/host/a.png",
    ]);
    expect(peak).toBe(3);
    expect(fixture.save).toHaveBeenCalledTimes(5);
  });

  it("rejects on the first failed upload and starts no further ones", async () => {
    const assets = ["a", "b", "c", "d", "e"].map((name) =>
      stageClientDraftAsset(new Blob([name], { type: "image/png" }), `${name}.png`),
    );
    await Promise.all(assets.map((asset) => asset.saved));
    const unhandled = vi.fn<(reason: unknown) => void>();
    process.on("unhandledRejection", unhandled);
    const pending: Array<(error: Error) => void> = [];
    fixture.save
      .mockRejectedValueOnce(new Error("upload failed"))
      .mockImplementation(
        () => new Promise<string>((_resolve, reject) => pending.push((error) => reject(error))),
      );

    await expect(
      materializeDraftSegments(
        project,
        assets.map((asset) => ({ kind: "attachment" as const, path: asset.path })),
        "new-thread",
      ),
    ).rejects.toThrow("upload failed");
    // Two workers were mid-upload when the first failed; they must settle quietly.
    pending.forEach((fail) => fail(new Error("late failure")));
    await new Promise((resolve) => setTimeout(resolve, 0));
    process.off("unhandledRejection", unhandled);

    expect(unhandled).not.toHaveBeenCalled();
    expect(fixture.save.mock.calls.length).toBeLessThanOrEqual(3);
  });

  it("proves a staged asset exists without reading its bytes", async () => {
    const asset = stageClientDraftAsset(new Blob([new Uint8Array(64)]), "big.bin");
    await asset.saved;
    const attachment = {
      id: "big",
      path: asset.path,
      name: "big.bin",
      isImage: false,
    };
    const get = vi.spyOn(IDBObjectStore.prototype, "get");
    const getKey = vi.spyOn(IDBObjectStore.prototype, "getKey");
    try {
      await preserveDraftSubmission({
        kind: "project",
        ownerId: "p",
        target: project,
        content: { segments: [], attachments: [attachment] },
        segments: [{ kind: "attachment", path: asset.path }],
        intent: "launch",
        configuration: {},
      });
      expect(
        (get.mock.contexts as IDBObjectStore[]).filter((store) => store.name === "assets"),
      ).toEqual([]);
      expect(
        (getKey.mock.contexts as IDBObjectStore[]).some((store) => store.name === "assets"),
      ).toBe(true);
    } finally {
      get.mockRestore();
      getKey.mockRestore();
    }
  });

  it("refuses to preserve a submission whose staged bytes are gone", async () => {
    const asset = { path: "poracode-draft-asset:never-saved" };
    await expect(
      preserveDraftSubmission({
        kind: "project",
        ownerId: "p",
        target: project,
        content: {
          segments: [],
          attachments: [{ id: "gone", path: asset.path, name: "gone.bin", isImage: false }],
        },
        segments: [{ kind: "attachment", path: asset.path }],
        intent: "launch",
        configuration: {},
      }),
    ).rejects.toThrow("save this draft");
  });

  it("refuses a second send after an unknown outcome even when a generated branch changes", async () => {
    const submission = await preserve("submitted", { branch: "generated-first" });
    const send = vi.fn<() => Promise<void>>(async () => {
      throw new RemoteClientError("response lost", 502, "network_error", {
        requestMayHaveCommitted: true,
      });
    });
    await expect(dispatchDraftSubmission(submission, send)).rejects.toThrow("response lost");
    await retireFailedDraftSubmission(submission.id);
    await expect(preserve("submitted", { branch: "generated-again" })).rejects.toThrow("confirm");
    expect(send).toHaveBeenCalledOnce();
    expect(await readClientSubmission(submission.id)).toMatchObject({ state: "uncertain" });
  });

  it("permits an explicit retry after a definite refusal", async () => {
    const first = await preserve();
    await expect(
      dispatchDraftSubmission(first, async () => {
        throw new Error("refused before effect");
      }),
    ).rejects.toThrow("refused");
    const retry = await preserve();
    expect(retry.checkpoint.draftId).toBe(first.checkpoint.draftId);
    expect(retry.checkpoint.revision).toBe(first.checkpoint.revision);
    expect(await listClientSubmissions()).toEqual([expect.objectContaining({ id: retry.id })]);
  });

  it("retires a claimed submission after a definite failure so the draft can be retried", async () => {
    const submission = await preserve();
    await claimClientSubmission(submission.id);
    await updateClientSubmission(submission.id, "failed");
    await retireFailedDraftSubmission(submission.id);
    expect(await readClientSubmission(submission.id)).toBeUndefined();
    const retry = await preserve();
    expect(retry.checkpoint.draftId).toBe(submission.checkpoint.draftId);
  });

  it("keeps an in-flight project launch if its outcome could not be recorded", async () => {
    const submission = await preserve();
    await claimClientSubmission(submission.id);
    await retireFailedDraftSubmission(submission.id);
    expect(await readClientSubmission(submission.id)).toMatchObject({ state: "dispatching" });
    await expect(preserve()).rejects.toThrow("confirm");
  });

  it("refuses a replaced target immediately before dispatch", async () => {
    let current = true;
    fixture.owner = { isCurrent: () => current, withClient: async (run) => run({}) };
    const submission = await preserve();
    current = false;
    const send = vi.fn<() => Promise<void>>(async () => undefined);
    await expect(dispatchDraftSubmission(submission, send)).rejects.toThrow(
      "Remote server not found",
    );
    expect(send).not.toHaveBeenCalled();
  });

  it("does not upload to a replacement owner while preserving a send", async () => {
    let originalCurrent = true;
    fixture.owner = { isCurrent: () => originalCurrent, withClient: async (run) => run({}) };
    const asset = stageClientDraftAsset(
      new Blob(["private bytes"], { type: "image/png" }),
      "private.png",
    );
    await asset.saved;
    const submission = await preserve();
    originalCurrent = false;
    const upload = vi.fn<() => Promise<string>>().mockResolvedValue("/replacement/private.png");
    fixture.owner = {
      isCurrent: () => true,
      withClient: async (run) => run({ uploadAttachment: upload }),
    };
    await expect(
      materializeDraftSegments(
        project,
        [{ kind: "attachment", path: asset.path }],
        "thread",
        submission.isTargetCurrent,
      ),
    ).rejects.toThrow("Remote server not found");
    expect(upload).not.toHaveBeenCalled();
  });

  it("refuses a missing paired owner before uploading through the managed fallback", async () => {
    const asset = stageClientDraftAsset(new Blob(["private bytes"]), "private.png");
    await asset.saved;
    await expect(
      materializeDraftSegments(
        { ...project, remoteServerId: "deleted-host" },
        [{ kind: "attachment", path: asset.path }],
        "thread",
      ),
    ).rejects.toThrow("Remote server not found");
    expect(fixture.save).not.toHaveBeenCalled();
  });

  it("leaves newer typing intact when an older send is accepted", async () => {
    const submission = await preserve();
    await dispatchDraftSubmission(submission, async () => undefined);
    composerDraftStorage()!.save("project", "p", content("next message"));
    const clear = vi.fn<() => void>();
    expect(await acceptDraftSubmission(submission, clear)).toBe(false);
    expect(clear).not.toHaveBeenCalled();
    expect(composerDraftStorage()!.load("project").p).toEqual(content("next message"));
    expect(await listClientSubmissions()).toEqual([]);
  });

  it("keeps a known acceptance receipt if local cleanup fails", async () => {
    const submission = await preserve();
    await dispatchDraftSubmission(submission, async () => undefined);
    const remove = vi.spyOn(Storage.prototype, "removeItem").mockImplementationOnce(() => {
      throw new Error("storage unavailable");
    });
    try {
      await expect(acceptDraftSubmission(submission)).rejects.toMatchObject({
        code: "client_draft_retirement_failed",
        requestMayHaveCommitted: true,
      });
      expect(await readClientSubmission(submission.id)).toMatchObject({ state: "accepted" });
    } finally {
      remove.mockRestore();
    }
    await acceptDraftSubmission(submission);
    expect(composerDraftStorage()!.load("project").p).toBeUndefined();
  });

  it("warms image draft asset previews during preserveDraftSubmission and skips non-images", async () => {
    await withStubbedObjectUrls("blob:warmed-image-", async (createObjectURL) => {
      const imageAsset = stageClientDraftAsset(
        new Blob([new Uint8Array([1, 2, 3])], { type: "image/png" }),
        "Image 1.png",
      );
      const textAsset = stageClientDraftAsset(
        new Blob(["hello"], { type: "text/plain" }),
        "notes.txt",
      );
      await Promise.all([imageAsset.saved, textAsset.saved]);

      await preserveDraftSubmission({
        kind: "project",
        ownerId: "p",
        target: project,
        content: {
          segments: [],
          attachments: [
            {
              id: "img",
              path: imageAsset.path,
              name: "Image 1.png",
              isImage: true,
              mimeType: "image/png",
            },
            {
              id: "txt",
              path: textAsset.path,
              name: "notes.txt",
              isImage: false,
              mimeType: "text/plain",
            },
          ],
        },
        segments: [
          { kind: "attachment", path: imageAsset.path, mimeType: "image/png" },
          { kind: "attachment", path: textAsset.path, mimeType: "text/plain" },
        ],
        intent: "launch",
        configuration: {},
      });

      expect(resolveClientDraftAssetPreview(imageAsset.path)).toBe("blob:warmed-image-1");
      expect(resolveClientDraftAssetPreview(textAsset.path)).toBe("");
      expect(createObjectURL).toHaveBeenCalledTimes(1);
    });
  });

  it("admits uploaded image bytes into paired remote store cache and skips non-images", async () => {
    const originalAdmit = useRemoteServersStore.getState().admitUploadedLocalImage;
    const admitMock = vi.fn<typeof originalAdmit>().mockResolvedValue(undefined);
    useRemoteServersStore.setState({ admitUploadedLocalImage: admitMock });
    try {
      const bytes = new Uint8Array([9, 8, 7]);
      const imageAsset = stageClientDraftAsset(
        new Blob([bytes], { type: "image/png" }),
        "shot.png",
      );
      const svgBytes = new Uint8Array([60, 115, 118, 103, 47, 62]);
      const svgAsset = stageClientDraftAsset(new Blob([svgBytes]), "diagram.svg");
      const fileAsset = stageClientDraftAsset(new Blob(["abc"], { type: "text/plain" }), "log.txt");
      await Promise.all([imageAsset.saved, svgAsset.saved, fileAsset.saved]);

      const uploadAttachmentBlob = vi
        .fn<({ fileName }: { fileName: string }) => Promise<string>>()
        .mockImplementation(async ({ fileName }) => `/remote/attachments/${fileName}`);
      fixture.owner = {
        kind: "paired",
        connectionKey: "desktop-1",
        isCurrent: () => true,
        withClient: async (run) => run({ uploadAttachmentBlob }),
      };

      const materialized = await materializeDraftSegments(
        { ...project, remoteServerId: "desktop-1" },
        [
          { kind: "attachment", path: imageAsset.path, mimeType: "image/png" },
          { kind: "attachment", path: svgAsset.path },
          { kind: "attachment", path: fileAsset.path, mimeType: "text/plain" },
        ],
        "draft-1",
      );

      expect(materialized).toEqual([
        { kind: "attachment", path: "/remote/attachments/shot.png", mimeType: "image/png" },
        {
          kind: "attachment",
          path: "/remote/attachments/diagram.svg",
          mimeType: "application/octet-stream",
        },
        { kind: "attachment", path: "/remote/attachments/log.txt", mimeType: "text/plain" },
      ]);
      expect(admitMock).toHaveBeenCalledTimes(2);
      expect(admitMock).toHaveBeenCalledWith("desktop-1", "/remote/attachments/shot.png", {
        bytes,
        contentType: "image/png",
      });
      expect(admitMock).toHaveBeenCalledWith("desktop-1", "/remote/attachments/diagram.svg", {
        bytes: svgBytes,
        contentType: "image/svg+xml",
      });
    } finally {
      useRemoteServersStore.setState({ admitUploadedLocalImage: originalAdmit });
    }
  });

  it("admits uploaded image bytes into browser bridge cache and skips stale targets", async () => {
    await withStubbedObjectUrls("blob:bridge-uploaded-", async () => {
      const uploadAttachmentBlob = vi
        .fn<() => Promise<string>>()
        .mockResolvedValue("/host/attachments/bridge.png");
      const mockBridgeClient = {
        endpoint: "https://host.test",
        uploadAttachmentBlob,
        fetchTicketedImageBytes: vi.fn<() => Promise<never>>(),
        localImageUrl: () => "",
        imageRefUrl: () => "",
      } as unknown as RemoteDesktopClient;
      setRemoteBridgeClient(mockBridgeClient);
      try {
        const asset = stageClientDraftAsset(
          new Blob([new Uint8Array([4, 5, 6])], { type: "image/png" }),
          "bridge.png",
        );
        await asset.saved;

        await materializeDraftSegments(
          project,
          [{ kind: "attachment", path: asset.path, mimeType: "image/png" }],
          "draft-bridge",
        );

        expect(getRemoteBridgeImageReadiness()?.resolvePath("/host/attachments/bridge.png")).toBe(
          "blob:bridge-uploaded-1",
        );

        // When the target becomes stale before admission, skip caching.
        let targetCurrent = true;
        const staleAsset = stageClientDraftAsset(
          new Blob([new Uint8Array([1, 1])], { type: "image/png" }),
          "stale.png",
        );
        await staleAsset.saved;
        const originalAdmit = useRemoteServersStore.getState().admitUploadedLocalImage;
        const admitMock = vi.fn<typeof originalAdmit>().mockResolvedValue(undefined);
        useRemoteServersStore.setState({ admitUploadedLocalImage: admitMock });
        fixture.owner = {
          kind: "paired",
          connectionKey: "desktop-2",
          isCurrent: () => true,
          withClient: async () => {
            targetCurrent = false;
            return "/remote/stale.png";
          },
        };
        try {
          await expect(
            materializeDraftSegments(
              { ...project, remoteServerId: "desktop-2" },
              [{ kind: "attachment", path: staleAsset.path, mimeType: "image/png" }],
              "draft-stale",
              () => targetCurrent,
            ),
          ).rejects.toThrow("Remote server not found");
          expect(admitMock).not.toHaveBeenCalled();
        } finally {
          useRemoteServersStore.setState({ admitUploadedLocalImage: originalAdmit });
        }
      } finally {
        setRemoteBridgeClient(null);
      }
    });
  });

  it("resumes an unsaved desktop attachment via streaming import and preserves 413 size errors", async () => {
    fixture.draftImportToken = "submission-token";
    const videoBytes = new Uint8Array([1, 2, 3, 4]);
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        new Response(videoBytes, {
          status: 200,
          headers: { "content-type": "application/octet-stream" },
        }),
      )
      .mockResolvedValueOnce(
        new Response("Client draft attachment exceeds the upload size limit.", { status: 413 }),
      );
    try {
      const okPath = "poracode-draft-asset:resume-video/BloodHeroUI.mp4";
      const submission = await preserveDraftSubmission({
        kind: "project",
        ownerId: "p",
        target: project,
        content: {
          segments: [],
          attachments: [
            {
              id: "vid",
              path: okPath,
              name: "BloodHeroUI.mp4",
              mimeType: "video/mp4",
              isImage: false,
              source: { path: "C:\\Users\\me\\Downloads\\BloodHeroUI.mp4" },
            },
          ],
        },
        segments: [{ kind: "attachment", path: okPath, mimeType: "video/mp4" }],
        intent: "launch",
        configuration: {},
      });
      expect(submission.segments).toEqual([
        { kind: "attachment", path: okPath, mimeType: "video/mp4" },
      ]);
      expect(fetchSpy).toHaveBeenNthCalledWith(
        1,
        "poracode-local://local/C:/Users/me/Downloads/BloodHeroUI.mp4?draftImport=submission-token",
      );

      const hugePath = "poracode-draft-asset:resume-huge/Huge.mp4";
      await expect(
        preserveDraftSubmission({
          kind: "project",
          ownerId: "p",
          target: project,
          content: {
            segments: [],
            attachments: [
              {
                id: "huge",
                path: hugePath,
                name: "Huge.mp4",
                mimeType: "video/mp4",
                isImage: false,
                source: { path: "C:\\Users\\me\\Downloads\\Huge.mp4" },
              },
            ],
          },
          segments: [{ kind: "attachment", path: hugePath, mimeType: "video/mp4" }],
          intent: "launch",
          configuration: {},
        }),
      ).rejects.toMatchObject({ code: "attachment_too_large" });
    } finally {
      fetchSpy.mockRestore();
      fixture.draftImportToken = null;
    }
  });
});
