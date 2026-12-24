import "@/renderer/testUtils/clientDraftDatabase";
import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const remote = vi.hoisted(() => ({ session: false }));
const lightbox = vi.hoisted(() => ({
  open: vi.fn<
    (
      attachments: Attachment[],
      index: number,
      imageUrlForPath?: (path: string) => string,
      readiness?: RemoteImageReadiness,
      composerId?: string,
    ) => void
  >(),
}));

vi.mock("@/renderer/components/composer/ImageLightbox", () => ({
  openAttachmentLightbox: lightbox.open,
}));

vi.mock("@/renderer/bridge", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/renderer/bridge")>();
  return { ...actual, isRemoteSession: () => remote.session };
});
import type { Thread } from "@/shared/contracts";
import { attachmentImageUrl, type Attachment } from "@/renderer/components/composer/useAttachments";
import { stageClientDraftAsset } from "@/renderer/state/composerDrafts/clientDraftDatabase";
import { localImageThumbUrl } from "@/shared/localImageThumb";
import { toLocalFileUrl } from "@/shared/promptContent";
import { AppProvider } from "@/renderer/components/ui/provider";
import { useAppStore } from "@/renderer/state/appStore";
import type { RemoteImageReadiness } from "@/renderer/state/remoteServers/environmentSessions";
import type { RuntimeChatItem } from "@/renderer/state/slices/runtimeEventSlice";
import * as threadGallery from "@/renderer/components/thread/useThreadGalleryImages";
import { ChatPaneActionsContext } from "../../chatPaneActionsContext";
import { UserMessage } from "./UserMessage";

const threadId = "thread-1";
const imagePath = "C:\\tmp\\screenshot.png";

function thread(remoteServerId?: string): Thread {
  const now = "2026-01-01T00:00:00.000Z";
  return {
    id: threadId,
    projectId: "project-1",
    title: "Thread",
    agentKind: "copilot",
    config: { model: "fixture" },
    status: "working",
    attention: "none",
    canResumeWithConfig: false,
    archived: false,
    done: false,
    starred: false,
    presentationMode: "gui",
    createdAt: now,
    updatedAt: now,
    ...(remoteServerId ? { remoteServerId } : {}),
  };
}

function userMessage(followUp?: string): RuntimeChatItem {
  return {
    id: "user-1",
    type: "user_message",
    state: "completed",
    streams: {},
    payload: {
      content: [
        { kind: "text", text: "look at this" },
        {
          kind: "image",
          mimeType: "image/png",
          dataUrl: toLocalFileUrl(imagePath),
          path: imagePath,
          name: "screenshot.png",
          source: "attachment",
        },
        ...(followUp ? [{ kind: "text", text: followUp }] : []),
      ],
    },
  };
}

function pendingReadiness(): RemoteImageReadiness & { requestPath: ReturnType<typeof vi.fn> } {
  const requestPath = vi.fn<(path: string) => void>();
  return {
    resolveRef: () => "",
    subscribeRef: () => () => undefined,
    requestRef: () => undefined,
    resolvePath: () => "",
    subscribePath: () => () => undefined,
    requestPath,
  };
}

function renderMessage(readiness: RemoteImageReadiness) {
  return render(
    <AppProvider>
      <ChatPaneActionsContext.Provider
        value={{ threadId, remoteImageReadiness: readiness, remoteImageRefUrl: () => "" }}
      >
        <UserMessage threadId={threadId} item={userMessage()} checkpointRevert={null} />
      </ChatPaneActionsContext.Provider>
    </AppProvider>,
  );
}

beforeEach(() => {
  remote.session = false;
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});

afterEach(() => {
  lightbox.open.mockReset();
  useAppStore.setState({ threads: [] });
  vi.unstubAllGlobals();
});

it("paints an own-host attachment from the local file URL without waiting on the image cache", () => {
  useAppStore.setState({ threads: [thread()] });
  const readiness = pendingReadiness();
  renderMessage(readiness);

  expect(screen.getByAltText("screenshot.png")).toHaveAttribute(
    "src",
    localImageThumbUrl(toLocalFileUrl(imagePath), 32),
  );
  expect(readiness.requestPath).not.toHaveBeenCalled();
});

it("opens the full-size original, not the thumbnail, from an own-host attachment", () => {
  useAppStore.setState({ threads: [thread()] });
  renderMessage(pendingReadiness());

  fireEvent.click(screen.getByRole("button", { name: "Preview screenshot.png" }));
  const [attachments, index, imageUrlForPath, , composerId] = lightbox.open.mock.calls[0]!;
  expect(composerId).toBe(threadId);
  expect(attachmentImageUrl(attachments[index]!, imageUrlForPath)).toBe(toLocalFileUrl(imagePath));
});

it("keeps a host-held attachment on the image cache instead of the local file protocol", () => {
  useAppStore.setState({ threads: [thread("desktop-1")] });
  const readiness = pendingReadiness();
  const { container } = renderMessage(readiness);

  expect(container.querySelector("img")?.getAttribute("src") ?? "").toBe("");
  expect(screen.getByRole("button", { name: "Preview screenshot.png" })).toBeInTheDocument();
  const [requestedPath, priority] = readiness.requestPath.mock.calls[0] ?? [];
  expect(requestedPath).toBe(imagePath);
  expect(priority).toMatch(/^(foreground|background)$/);
  fireEvent.click(screen.getByRole("button", { name: "Preview screenshot.png" }));
  expect(lightbox.open.mock.calls[0]?.[3]).toBe(readiness);
});

it("keeps a browser session without a remote id on the image cache", () => {
  remote.session = true;
  useAppStore.setState({ threads: [thread()] });
  const readiness = pendingReadiness();
  const { container } = renderMessage(readiness);

  expect(container.querySelector("img")?.getAttribute("src") ?? "").not.toContain(
    "poracode-local:",
  );
  expect(readiness.requestPath).toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Preview screenshot.png" }));
  expect(lightbox.open.mock.calls[0]?.[3]).toBe(readiness);
});

it("paints a remote optimistic user message draft asset immediately and transitions to the admitted uploaded path without a skeleton flash", async () => {
  const createObjectURL = vi.fn<(source: Blob) => string>(() => "blob:draft-user-msg-1");
  const revokeObjectURL = vi.fn<(url: string) => void>();
  const prevCreate = Object.getOwnPropertyDescriptor(URL, "createObjectURL");
  const prevRevoke = Object.getOwnPropertyDescriptor(URL, "revokeObjectURL");
  Object.assign(URL, { createObjectURL, revokeObjectURL });
  try {
    useAppStore.setState({ threads: [thread("desktop-1")] });
    const staged = stageClientDraftAsset(
      new Blob([new Uint8Array([1, 2, 3])], { type: "image/png" }),
      "Image 1.png",
    );
    await staged.saved;
    const uploadedPath = "/Users/remote/.poracode/attachments/draft-1/Image 1.png";
    const readiness: RemoteImageReadiness = {
      resolveRef: () => "",
      subscribeRef: () => () => undefined,
      requestRef: () => undefined,
      resolvePath: (path, variant) =>
        path === uploadedPath && variant !== "card" ? "blob:admitted-upload-1" : "",
      subscribePath: () => () => undefined,
      requestPath: () => undefined,
    };
    const makeItem = (path: string, omitName = false): RuntimeChatItem => ({
      id: "user-optimistic-1",
      type: "user_message",
      state: "completed",
      streams: {},
      payload: {
        content: [
          {
            kind: "image",
            mimeType: "image/png",
            dataUrl: toLocalFileUrl(path),
            path,
            ...(omitName ? {} : { name: path === staged.path ? "Image%201.png" : "Image 1.png" }),
            source: "attachment",
          },
          { kind: "text", text: "Please check this" },
        ],
      },
    });

    const { rerender, container } = render(
      <AppProvider>
        <ChatPaneActionsContext.Provider
          value={{ threadId, remoteImageReadiness: readiness, remoteImageRefUrl: () => "" }}
        >
          <UserMessage
            threadId={threadId}
            item={makeItem(staged.path, true)}
            checkpointRevert={null}
          />
        </ChatPaneActionsContext.Provider>
      </AppProvider>,
    );

    const img = await screen.findByAltText("Image 1.png");
    expect(img).toHaveAttribute("src", "blob:draft-user-msg-1");
    expect(container.querySelector('[role="img"][aria-label="Image 1.png"]')).toBeNull();

    // Still decodes legacy percent-encoded block.name values and clicks open lightbox directly.
    const gallerySpy = vi.spyOn(threadGallery, "getThreadGalleryImages").mockReturnValue([
      {
        src: "",
        alt: "Pending.png",
        fileName: "Pending.png",
        mime: "image/png",
        resource: { key: "path:/remote/pending.png" } as never,
      },
      {
        src: "https://host/other.png",
        alt: "Other.png",
        fileName: "Other.png",
        mime: "image/png",
      },
    ]);
    const openGallerySpy = vi
      .spyOn(threadGallery, "openThreadGallery")
      .mockImplementation(() => {});
    rerender(
      <AppProvider>
        <ChatPaneActionsContext.Provider
          value={{ threadId, remoteImageReadiness: readiness, remoteImageRefUrl: () => "" }}
        >
          <UserMessage threadId={threadId} item={makeItem(staged.path)} checkpointRevert={null} />
        </ChatPaneActionsContext.Provider>
      </AppProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Preview Image 1.png" }));
    expect(openGallerySpy).not.toHaveBeenCalled();
    expect(lightbox.open).toHaveBeenCalledTimes(1);

    rerender(
      <AppProvider>
        <ChatPaneActionsContext.Provider
          value={{ threadId, remoteImageReadiness: readiness, remoteImageRefUrl: () => "" }}
        >
          <UserMessage threadId={threadId} item={makeItem(uploadedPath)} checkpointRevert={null} />
        </ChatPaneActionsContext.Provider>
      </AppProvider>,
    );

    const updatedImg = screen.getByAltText("Image 1.png");
    expect(updatedImg).toHaveAttribute("src", "blob:admitted-upload-1");
    expect(container.querySelector('[role="img"][aria-label="Image 1.png"]')).toBeNull();

    // Admitted uploaded image resolves through readiness.resolvePath to match thread gallery.
    remote.session = true;
    useAppStore.setState({ threads: [thread()] });
    gallerySpy.mockReturnValue([
      {
        src: "blob:admitted-upload-1",
        alt: "Image 1.png",
        fileName: "Image 1.png",
        mime: "image/png",
      },
      {
        src: "blob:other-2",
        alt: "Other.png",
        fileName: "Other.png",
        mime: "image/png",
      },
    ]);
    fireEvent.click(screen.getByRole("button", { name: "Preview Image 1.png" }));
    expect(openGallerySpy).toHaveBeenCalledWith(
      expect.any(Array),
      "blob:admitted-upload-1",
      0,
      threadId,
    );
    gallerySpy.mockRestore();
    openGallerySpy.mockRestore();
  } finally {
    if (prevCreate) Object.defineProperty(URL, "createObjectURL", prevCreate);
    else Reflect.deleteProperty(URL, "createObjectURL");
    if (prevRevoke) Object.defineProperty(URL, "revokeObjectURL", prevRevoke);
    else Reflect.deleteProperty(URL, "revokeObjectURL");
  }
});

it("shows a canvas prompt on its image instead of in the message", () => {
  render(
    <AppProvider>
      <UserMessage
        threadId={threadId}
        item={userMessage(
          "\n\nCanvas area 1 of 1 (the last attached image), from https://shop.test/cart:\nMake this bigger\n",
        )}
        checkpointRevert={null}
      />
    </AppProvider>,
  );
  const chip = screen.getByRole("button", { name: "Preview screenshot.png" });
  expect(chip).toHaveTextContent("Make this bigger");
  expect(screen.getByText("Make this bigger")).toHaveAttribute(
    "title",
    "Make this bigger\nhttps://shop.test/cart",
  );
  expect(document.querySelector("[data-user-message-content]")).toHaveTextContent(/^look at this$/);
});
