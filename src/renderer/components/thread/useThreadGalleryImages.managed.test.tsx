import {
  createImageActivation,
  createObjectUrl,
  emitManagedBackendReset,
  imageBytes,
  installManagedImageRuntime,
  installRemoteImageRuntime,
  installImageEnvironmentProjection,
  projectImageFixtureThread,
  publishImageActivation,
  revokeObjectUrl,
  setupManagedImageFixture,
  teardownManagedImageFixture,
} from "@/renderer/state/managedLoopbackImages.testFixtures";
import {
  act,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Thread } from "@/shared/contracts";
import { HOME_PROJECT_ID } from "@/shared/homeScope";
import { remoteImageRef } from "@/shared/remote";
import type { RemoteEnvironmentImageBytes } from "@/shared/remote/clientEnvironmentImages";
import { setRemoteImageRefResolver } from "@/shared/imageRefDisplay";
import { setRemoteLocalImageResolver } from "@/shared/localImageDisplay";
import { toLocalFileUrl } from "@/shared/promptContent";
import {
  getRemoteBridgeImageReadiness,
  resolveRemoteBridgeLocalImagePath,
  setRemoteBridgeClient,
} from "@/renderer/browser/remoteBridge";
import { useAppStore } from "@/renderer/state/appStore";
import { useRemoteServersStore } from "@/renderer/state/remoteServersStore";
import type { RemoteServerRecord } from "@/renderer/state/remoteServers/types";
import {
  installManagedLoopbackImages,
  readManagedLoopbackImageSession,
} from "@/renderer/state/managedLoopbackImages";
import { useRemoteImageRefUrl } from "@/renderer/state/remoteServers/useRemoteImageReadiness";
import { AppProvider } from "@/renderer/components/ui/provider";
import { usePanelStore } from "@/renderer/state/panelStore";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import { usePanelVisibility } from "@/renderer/views/MainView/parts/AppShell/parts/usePanelVisibility";
import { ThreadDocksPanel } from "./ThreadDocksPanel";
import { ThreadImagesBubble } from "./ThreadImagesBubble";
import { ImageLightboxHost } from "@/renderer/components/composer/ImageLightbox";
import {
  getThreadGalleryImages,
  openThreadGallery,
  useThreadGalleryImages,
  useThreadGalleryCollection,
} from "./useThreadGalleryImages";
import {
  buildGalleryResolversFromState,
  invalidateCachedThreadGallery,
} from "./ChatPane/parts/items/threadGalleryImages";

const threadId = "managed-gallery";
const inline =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0WQAAAAASUVORK5CYII=";
const hostRef = {
  threadId,
  itemId: "ref-only",
  path: ["images", 0],
  mime: "image/png",
  bytes: 4,
  width: 1024,
  height: 768,
};

function seedThread(projectId = "project", remoteServerId?: string): void {
  useAppStore.setState({
    threads: [
      {
        id: threadId,
        projectId,
        title: "Managed image gallery",
        agentKind: "acp-generic",
        config: { model: "fixture-model" },
        status: "idle",
        attention: "none",
        archived: false,
        done: false,
        starred: false,
        canResumeWithConfig: false,
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
        ...(remoteServerId !== undefined ? { remoteServerId } : {}),
      } satisfies Thread,
    ],
    projects: [{ id: projectId, location: { kind: "posix", path: "/fixture" } }],
    runtimeItemIdsByThread: { [threadId]: ["ref-only", "inline-first"] },
    runtimeItemsByIdByThread: {
      [threadId]: {
        "ref-only": {
          id: "ref-only",
          type: "image_view",
          state: "completed",
          streams: {},
          payload: { images: [remoteImageRef(hostRef)] },
        },
        "inline-first": {
          id: "inline-first",
          type: "tool_call",
          state: "completed",
          streams: {},
          payload: {
            name: "Read",
            status: "success",
            images: [inline],
          },
        },
      },
    },
    runtimeStructuralVersionByThread: { [threadId]: 1 },
  } as never);
}

function mountLightbox() {
  return render(
    <AppProvider>
      <ImageLightboxHost />
    </AppProvider>,
  );
}

function addLocalPathItems(): void {
  useAppStore.setState((state) => ({
    runtimeItemIdsByThread: {
      [threadId]: [...state.runtimeItemIdsByThread[threadId]!, "attachment", "markdown"],
    },
    runtimeItemsByIdByThread: {
      [threadId]: {
        ...state.runtimeItemsByIdByThread[threadId],
        attachment: {
          id: "attachment",
          type: "user_message",
          state: "completed",
          streams: {},
          payload: { content: [{ kind: "image", source: "attachment", path: "/tmp/local.png" }] },
        },
        markdown: {
          id: "markdown",
          type: "assistant_message",
          state: "completed",
          streams: {},
          payload: { content: [{ kind: "text", text: "![native](images/native.png)" }] },
        },
      },
    },
  }));
}

beforeEach(() => {
  setupManagedImageFixture();
  useRemoteServersStore.setState({ servers: [], runtime: {} });
  invalidateCachedThreadGallery(threadId);
  setRemoteImageRefResolver(() => "https://poisoned.test/image");
});
afterEach(teardownManagedImageFixture);

type ActivationClient = ReturnType<typeof createImageActivation>["client"];

/** Paths fetched so far; downscaled card previews carry a `variant` query, originals do not. */
function fetchedPaths(client: ActivationClient, kind: "original" | "card"): string[] {
  return vi
    .mocked(client.fetchTicketedImageBytes)
    .mock.calls.map(([path]) => path)
    .filter((path) => path.includes("variant=") === (kind === "card"));
}

it("keeps layout and hidden dock consumers passive until the gallery is visible", async () => {
  const activation = createImageActivation();
  publishImageActivation(activation);
  installManagedImageRuntime();
  seedThread();
  useAppStore.setState({ view: { kind: "thread", panes: [threadId] } });
  usePanelStore.setState({ threadDocksPanelOpen: false, rightPanelTab: "git" });
  useSharedSettings.setState({ threadDocksPlacement: "right" });
  const layout = renderHook(() => usePanelVisibility());
  const dock = render(
    <AppProvider>
      <ThreadDocksPanel threadId={threadId} visible={false} />
    </AppProvider>,
  );
  expect(activation.client.fetchTicketedImageBytes).not.toHaveBeenCalled();
  act(() => usePanelStore.getState().openThreadDocksPanel("images"));
  expect(layout.result.current.sidePanelOpen).toBe(true);
  dock.rerender(
    <AppProvider>
      <ThreadDocksPanel threadId={threadId} visible />
    </AppProvider>,
  );
  await waitFor(() => expect(activation.client.fetchTicketedImageBytes).toHaveBeenCalledTimes(1));
});

function seedLargePendingRef(): void {
  // Above the card threshold, so its card and its original are separate coordinates.
  const largeRef = { ...hostRef, bytes: 300_000 };
  useAppStore.setState((state) => ({
    runtimeItemsByIdByThread: {
      [threadId]: {
        ...state.runtimeItemsByIdByThread[threadId],
        "ref-only": {
          ...state.runtimeItemsByIdByThread[threadId]!["ref-only"]!,
          payload: { images: [remoteImageRef(largeRef)] },
        },
      },
    },
  }));
}

it("requests a pending full-resolution gallery image only when selected in the lightbox", async () => {
  const activation = createImageActivation();
  publishImageActivation(activation);
  installManagedImageRuntime();
  seedThread();
  seedLargePendingRef();
  const collection = renderHook(() =>
    useThreadGalleryCollection(threadId, { requestPending: false }),
  );
  mountLightbox();
  expect(activation.client.fetchTicketedImageBytes).not.toHaveBeenCalled();
  act(() => openThreadGallery(collection.result.current.images, inline, 0, threadId));
  // The lightbox is chronological: the latest image opens at the right end.
  expect(screen.getByText("2 / 2")).toBeInTheDocument();
  // The pending neighbor slide prefetches its card only; the original waits until it is selected.
  await waitFor(() => expect(fetchedPaths(activation.client, "card")).toHaveLength(1));
  expect(fetchedPaths(activation.client, "original")).toEqual([]);
  fireEvent.keyDown(window, { key: "ArrowLeft" });
  await waitFor(() => expect(collection.result.current.images).toHaveLength(2));
  await waitFor(() => expect(fetchedPaths(activation.client, "original")).toHaveLength(1));
  expect(fetchedPaths(activation.client, "card")).toHaveLength(1);
  expect(screen.getByRole("img")).toHaveAttribute(
    "src",
    expect.stringMatching(/^blob:managed-image-\d+$/),
  );
});

it("prefetches a tiny pending neighbor as its own card without fetching it again when selected", async () => {
  const activation = createImageActivation();
  publishImageActivation(activation);
  installManagedImageRuntime();
  seedThread();
  const collection = renderHook(() =>
    useThreadGalleryCollection(threadId, { requestPending: false }),
  );
  mountLightbox();
  act(() => openThreadGallery(collection.result.current.images, inline, 0, threadId));
  expect(screen.getByText("2 / 2")).toBeInTheDocument();
  // A ref this small has no separate card: its card is the one and only coordinate.
  await waitFor(() => expect(activation.client.fetchTicketedImageBytes).toHaveBeenCalledTimes(1));
  expect(fetchedPaths(activation.client, "card")).toEqual([]);
  fireEvent.keyDown(window, { key: "ArrowLeft" });
  await waitFor(() => expect(collection.result.current.images).toHaveLength(2));
  expect(activation.client.fetchTicketedImageBytes).toHaveBeenCalledTimes(1);
  expect(screen.getByRole("img")).toHaveAttribute("src", "blob:managed-image-1");
});

it.each(["managed", "browser", "attached Electron"] as const)(
  "navigates all 66 %s images with a full cache and reloads evicted originals",
  async (surface) => {
    const activation = createImageActivation(async (path) => {
      const url = new URL(path, "http://fixture");
      const id = Number(url.pathname.match(/ref-(\d+)/)?.[1] ?? 0);
      return {
        ...imageBytes,
        bytes: new Uint8Array([id, url.searchParams.has("variant") ? 1 : 0]),
      };
    });
    publishImageActivation(activation);
    const host = installManagedImageRuntime();
    if (surface !== "managed") {
      installRemoteImageRuntime(surface, host);
      setRemoteBridgeClient(activation.client, null);
    }
    seedThread();
    const refs = Array.from({ length: 65 }, (_, index) => ({ ...hostRef, itemId: `ref-${index}` }));
    useAppStore.setState((state) => ({
      runtimeItemIdsByThread: { [threadId]: [...refs.map((ref) => ref.itemId), "inline-first"] },
      runtimeItemsByIdByThread: {
        [threadId]: {
          "inline-first": state.runtimeItemsByIdByThread[threadId]!["inline-first"]!,
          ...Object.fromEntries(
            refs.map((ref) => [
              ref.itemId,
              {
                id: ref.itemId,
                type: "image_view" as const,
                state: "completed" as const,
                streams: {},
                payload: { images: [remoteImageRef(ref)] },
              },
            ]),
          ),
        },
      },
    }));
    const readiness =
      surface === "managed"
        ? readManagedLoopbackImageSession()!.readiness
        : getRemoteBridgeImageReadiness()!;
    for (const ref of refs.slice(0, 64)) readiness.requestRef(ref, "foreground", "card");
    await waitFor(() => expect(createObjectUrl).toHaveBeenCalledTimes(64));
    const collection = renderHook(() =>
      useThreadGalleryCollection(threadId, { requestPending: false }),
    );
    expect(collection.result.current.images).toHaveLength(1);
    expect(collection.result.current.pendingRemoteRefs).toHaveLength(65);
    render(
      <AppProvider>
        <ThreadImagesBubble threadId={threadId} />
      </AppProvider>,
    );
    expect(document.querySelector("[data-images-bubble]")).toHaveTextContent("66");
    mountLightbox();
    act(() => openThreadGallery(collection.result.current.images, inline, 0, threadId));
    expect(screen.getByText("66 / 66")).toBeInTheDocument();
    /** The open image paints the original bytes of `ref-<id>`, whatever order they arrived in. */
    const expectOriginal = async (id: number) => {
      const src = screen.getByRole("img").getAttribute("src") ?? "";
      const blob =
        createObjectUrl.mock.calls[Number(src.match(/^blob:managed-image-(\d+)$/)?.[1]) - 1]?.[0];
      expect(blob && [...new Uint8Array(await blob.arrayBuffer())]).toEqual([id, 0]);
    };
    // Opening loads the six nearest strip tiles (ref-59 to ref-64). The next six are speculative
    // and never displace a full cache. Refs this small have no separate card, so a tile's card is
    // its original; the seeded cards stay at 64.
    await waitFor(() => expect(fetchedPaths(activation.client, "original")).toHaveLength(6));
    expect(fetchedPaths(activation.client, "card")).toHaveLength(64);
    for (let index = 0; index < 65; index++) {
      fireEvent.keyDown(window, { key: "ArrowLeft" });
      expect(screen.getByText(`${65 - index} / 66`)).toBeInTheDocument();
      await waitFor(() => expectOriginal(64 - index));
    }
    // The earliest image has nothing before it: ArrowLeft stops instead of wrapping to the last.
    fireEvent.keyDown(window, { key: "ArrowLeft" });
    expect(screen.getByText("1 / 66")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Previous image" })).toBeDisabled();
    // Each of the 65 pending originals was fetched once on the way (six already at open).
    expect(fetchedPaths(activation.client, "original")).toHaveLength(65);
    fireEvent.click(screen.getByRole("button", { name: "Open image 66 of 66" }));
    expect(screen.getByRole("img")).toHaveAttribute("src", inline);
    // The full cache evicted the six nearest tiles meanwhile, so each reloads once.
    await waitFor(() => expect(fetchedPaths(activation.client, "original")).toHaveLength(71));
    fireEvent.keyDown(window, { key: "ArrowLeft" });
    await waitFor(() => expectOriginal(64));
    expect(screen.getByText("65 / 66")).toBeInTheDocument();
    // Selecting ref-64 reuses its reloaded original; only ref-58, newly in range, reloads.
    await waitFor(() => expect(fetchedPaths(activation.client, "original")).toHaveLength(72));
    expect(fetchedPaths(activation.client, "card")).toHaveLength(64);
    expect(document.querySelector("[data-images-bubble]")).toHaveTextContent("66");
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
  },
  15_000,
);

it("retries a failed gallery download after the existing backoff expires", async () => {
  vi.useFakeTimers();
  try {
    const first = Promise.withResolvers<RemoteEnvironmentImageBytes>();
    const retry = Promise.withResolvers<RemoteEnvironmentImageBytes>();
    const activation = createImageActivation(() => retry.promise);
    vi.mocked(activation.client.fetchTicketedImageBytes).mockImplementationOnce(
      () => first.promise,
    );
    publishImageActivation(activation);
    installManagedImageRuntime();
    seedThread();
    const { result, unmount } = renderHook(() => useThreadGalleryImages(threadId));
    expect(activation.client.fetchTicketedImageBytes).toHaveBeenCalledOnce();
    await act(async () => first.reject(new Error("offline")));
    expect(result.current.map((image) => image.src)).toEqual([inline]);
    await act(async () => vi.advanceTimersByTimeAsync(14_999));
    expect(activation.client.fetchTicketedImageBytes).toHaveBeenCalledOnce();
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(activation.client.fetchTicketedImageBytes).toHaveBeenCalledTimes(2);
    await act(async () => retry.resolve(imageBytes));
    expect(result.current.map((image) => image.src)).toEqual([inline, "blob:managed-image-1"]);
    unmount();
  } finally {
    vi.useRealTimers();
  }
});

it("uses the paired host's Windows path decoder when its platform is unknown", async () => {
  const host = installManagedImageRuntime();
  installRemoteImageRuntime("browser", host);
  const activation = createImageActivation();
  setRemoteBridgeClient(activation.client, null);
  seedThread();
  const url = toLocalFileUrl("C:\\shots\\image.png");
  useAppStore.setState({
    runtimeItemIdsByThread: { [threadId]: ["windows-image"] },
    runtimeItemsByIdByThread: {
      [threadId]: {
        "windows-image": {
          id: "windows-image",
          type: "assistant_message",
          state: "completed",
          streams: {},
          payload: { content: [{ kind: "text", text: `![shot](${url})` }] },
        },
      },
    },
  });
  const resolvers = buildGalleryResolversFromState(useAppStore.getState(), threadId);
  expect(resolvers.localImagePathForUrl?.(url)).toBe(resolveRemoteBridgeLocalImagePath(url));
  expect(resolvers.localImagePathForUrl?.(url)).toBe("C:/shots/image.png");
  expect(activation.client.fetchTicketedImageBytes).not.toHaveBeenCalled();
  const { result } = renderHook(() => useThreadGalleryImages(threadId));
  await waitFor(() => expect(result.current[0]?.src).toBe("blob:managed-image-1"));
  expect(activation.client.fetchTicketedImageBytes).toHaveBeenCalledOnce();
  const [requestPath] = vi.mocked(activation.client.fetchTicketedImageBytes).mock.calls[0]!;
  expect(new URL(requestPath, activation.endpoint).searchParams.get("path")).toBe(
    "C:/shots/image.png",
  );
});

it("updates a mounted gallery and lightbox with every image from one tool row", async () => {
  const held = Promise.withResolvers<RemoteEnvironmentImageBytes>();
  const activation = createImageActivation(() => held.promise);
  publishImageActivation(activation);
  installManagedImageRuntime();
  seedThread();
  const trailingRef = { ...hostRef, itemId: "inline-first", path: ["images", 1] };
  useAppStore.setState((state) => ({
    runtimeItemsByIdByThread: {
      [threadId]: {
        ...state.runtimeItemsByIdByThread[threadId],
        "inline-first": {
          ...state.runtimeItemsByIdByThread[threadId]!["inline-first"]!,
          payload: { status: "success", images: [inline, remoteImageRef(trailingRef)] },
        },
      },
    },
  }));
  const { result } = renderHook(() => useThreadGalleryImages(threadId));
  expect(result.current.map((image) => image.src)).toEqual([inline]);
  expect(activation.client.fetchTicketedImageBytes).toHaveBeenCalledTimes(2);
  mountLightbox();
  const dock = render(
    <AppProvider>
      <ThreadImagesBubble threadId={threadId} />
      <ThreadDocksPanel threadId={threadId} visible={false} />
    </AppProvider>,
  );
  act(() => openThreadGallery(result.current, inline, 0, threadId));
  await act(async () => held.resolve(imageBytes));
  await waitFor(() =>
    expect(result.current.map((image) => image.src)).toEqual(["blob:managed-image-1", inline]),
  );
  // Each coordinate authenticates independently; equal bytes share one URL.
  expect(createObjectUrl).toHaveBeenCalledOnce();
  expect(activation.client.fetchTicketedImageBytes).toHaveBeenCalledTimes(2);
  expect(getThreadGalleryImages(threadId)).toBe(result.current);
  expect(document.querySelector("[data-images-bubble]")).toHaveTextContent("3");
  expect(screen.getByText("2 / 3")).toBeInTheDocument();
  // The expanded dock mosaic also renders thumbnails; scope to the lightbox.
  const lightbox = () => within(document.querySelector(".poracode-image-lightbox") as HTMLElement);
  expect(lightbox().getByRole("img")).toHaveAttribute("src", inline);
  fireEvent.click(screen.getByRole("button", { name: "Next image" }));
  expect(lightbox().getByRole("img")).toHaveAttribute("src", "blob:managed-image-1");
  // Reveal the retained dock before interacting; hidden presentation can pause.
  dock.rerender(
    <AppProvider>
      <ThreadImagesBubble threadId={threadId} />
      <ThreadDocksPanel threadId={threadId} visible />
    </AppProvider>,
  );
  expect(document.querySelector("[data-images-dock]")).toHaveTextContent("3");
  const dockView = within(document.querySelector("[data-images-dock]") as HTMLElement);
  // The dock's tiles run chronologically (oldest first, newest last), matching the lightbox.
  fireEvent.click(dockView.getByRole("button", { name: "Open image 1 of 3" }));
  expect(screen.getByText("1 / 3")).toBeInTheDocument();
  fireEvent.click(dockView.getByRole("button", { name: "Open image 3 of 3" }));
  expect(screen.getByText("3 / 3")).toBeInTheDocument();
});

it("retains pending browser attachments and project-relative markdown in lightbox order", async () => {
  const held = Promise.withResolvers<RemoteEnvironmentImageBytes>();
  const activation = createImageActivation(() => held.promise);
  const host = installManagedImageRuntime();
  installRemoteImageRuntime("browser", host);
  setRemoteBridgeClient(activation.client, null);
  seedThread();
  addLocalPathItems();
  const gallery = getThreadGalleryImages(threadId, { lightbox: true });
  expect(gallery.map((image) => image.resource?.key ?? image.src)).toEqual([
    "path:/fixture/images/native.png\0markdown",
    "path:/tmp/local.png",
    inline,
    'ref:managed-gallery/ref-only/["images",0]',
  ]);
  expect(activation.client.fetchTicketedImageBytes).not.toHaveBeenCalled();
  mountLightbox();
  act(() => openThreadGallery(gallery, undefined, 1, threadId));
  expect(screen.getByText("3 / 4")).toBeInTheDocument();
  expect(screen.getByRole("status")).toHaveTextContent("Loading…");
  // The selected image requests its card preview first, then the original. Its neighbors
  // prefetch their cards only; their originals are never requested.
  const requested = vi
    .mocked(activation.client.fetchTicketedImageBytes)
    .mock.calls.map(([path]) => path);
  const selectedPaths = requested.filter((path) =>
    path.includes(encodeURIComponent("/tmp/local.png")),
  );
  expect(selectedPaths).toHaveLength(2);
  expect(selectedPaths.some((path) => path.includes("variant=card"))).toBe(true);
  const neighborPaths = requested.filter((path) => !selectedPaths.includes(path));
  expect(neighborPaths.length).toBeGreaterThan(0);
  expect(neighborPaths.every((path) => path.includes("variant=card"))).toBe(true);
  await act(async () => held.resolve(imageBytes));
  expect(screen.getByRole("img")).toHaveAttribute("src", "blob:managed-image-1");
  expect(screen.getByText("3 / 4")).toBeInTheDocument();
});

it.each(["project", HOME_PROJECT_ID])(
  "preserves candidate order and updates an open lightbox from pending managed scope %s",
  async (projectId) => {
    const held = Promise.withResolvers<RemoteEnvironmentImageBytes>();
    const activation = createImageActivation(() => held.promise);
    publishImageActivation(activation);
    installManagedImageRuntime();
    seedThread(projectId);
    const { result } = renderHook(() => useThreadGalleryImages(threadId));
    expect(result.current.map((image) => image.src)).toEqual([inline]);
    expect(activation.client.fetchTicketedImageBytes).toHaveBeenCalledOnce();
    expect(getThreadGalleryImages(threadId)).toBe(result.current);
    mountLightbox();
    act(() => openThreadGallery(result.current, inline, 0, threadId));
    expect(screen.getByText("2 / 2")).toBeInTheDocument();
    await act(async () => held.resolve(imageBytes));
    await waitFor(() =>
      expect(result.current.map((image) => image.src)).toEqual([inline, "blob:managed-image-1"]),
    );
    expect(getThreadGalleryImages(threadId)).toBe(result.current);
    fireEvent.click(await screen.findByRole("button", { name: "Previous image" }));
    expect(screen.getByRole("img")).toHaveAttribute("src", "blob:managed-image-1");
    expect(activation.client.fetchTicketedImageBytes).toHaveBeenCalledOnce();
  },
);

it("invalidates fully-ready hook and click-time galleries on loss and same-port replacement", async () => {
  const first = createImageActivation();
  publishImageActivation(first);
  installManagedImageRuntime();
  seedThread();
  const slices = useAppStore.getState().runtimeItemsByIdByThread;
  const { result } = renderHook(() => useThreadGalleryImages(threadId));
  await waitFor(() => expect(result.current[1]?.src).toBe("blob:managed-image-1"));
  const ready = result.current;
  mountLightbox();
  act(() => openThreadGallery(ready, ready[1]!.src, 0, threadId));
  expect(screen.getByRole("img")).toHaveAttribute("src", "blob:managed-image-1");
  act(() => publishImageActivation(null));
  expect(result.current.map((image) => image.src)).toEqual([inline]);
  expect(getThreadGalleryImages(threadId)).toBe(result.current);
  expect(screen.getByRole("img")).toHaveAttribute("src", inline);
  expect(revokeObjectUrl).toHaveBeenCalledWith("blob:managed-image-1");
  const successor = createImageActivation();
  expect(successor.endpoint).toBe(first.endpoint);
  act(() => publishImageActivation(successor));
  await waitFor(() => expect(result.current[1]?.src).toBe("blob:managed-image-2"));
  expect(getThreadGalleryImages(threadId)).toBe(result.current);
  expect(successor.client.fetchTicketedImageBytes).toHaveBeenCalledOnce();
  expect(useAppStore.getState().runtimeItemsByIdByThread).toBe(slices);
  fireEvent.click(screen.getByRole("button", { name: "Previous image" }));
  expect(screen.getByRole("img")).toHaveAttribute("src", "blob:managed-image-2");
});

it.each(["same-port replacement", "supervisor-only reset"])(
  "fences pending completion and recovers an unchanged mounted gallery after %s",
  async (operation) => {
    const held = Promise.withResolvers<RemoteEnvironmentImageBytes>();
    const first = createImageActivation();
    vi.mocked(first.client.fetchTicketedImageBytes).mockImplementationOnce(() => held.promise);
    publishImageActivation(first);
    installManagedImageRuntime();
    seedThread();
    const { result } = renderHook(() => useThreadGalleryImages(threadId));
    const signal = vi.mocked(first.client.fetchTicketedImageBytes).mock.calls[0]![1];
    mountLightbox();
    act(() => openThreadGallery(result.current, inline, 0, threadId));
    const replacement = operation === "same-port replacement" ? createImageActivation() : first;
    act(() => {
      if (operation === "supervisor-only reset") emitManagedBackendReset();
      else publishImageActivation(replacement);
    });
    expect(signal.aborted).toBe(true);
    await act(async () => held.resolve(imageBytes));
    await waitFor(() => expect(result.current[1]?.src).toBe("blob:managed-image-1"));
    expect(createObjectUrl).toHaveBeenCalledOnce();
    expect(replacement.client.fetchTicketedImageBytes).toHaveBeenCalledTimes(
      operation === "supervisor-only reset" ? 2 : 1,
    );
    expect(getThreadGalleryImages(threadId)).toBe(result.current);
    fireEvent.click(screen.getByRole("button", { name: "Previous image" }));
    expect(screen.getByRole("img")).toHaveAttribute("src", "blob:managed-image-1");
  },
);

it("rebuilds a fully-ready lightbox and click-time cache on reset with the same client and no reopen", async () => {
  const activation = createImageActivation();
  publishImageActivation(activation);
  installManagedImageRuntime();
  seedThread();
  const { result } = renderHook(() => useThreadGalleryImages(threadId));
  await waitFor(() => expect(result.current[1]?.src).toBe("blob:managed-image-1"));
  mountLightbox();
  act(() => openThreadGallery(result.current, result.current[1]!.src, 0, threadId));
  act(emitManagedBackendReset);
  await waitFor(() => expect(result.current[1]?.src).toBe("blob:managed-image-2"));
  expect(revokeObjectUrl).toHaveBeenCalledWith("blob:managed-image-1");
  expect(activation.client.fetchTicketedImageBytes).toHaveBeenCalledTimes(2);
  expect(getThreadGalleryImages(threadId)).toBe(result.current);
  expect(screen.getByRole("img")).toHaveAttribute("src", "blob:managed-image-2");
  // The earliest image has nothing before it: navigation stops instead of wrapping to the last.
  expect(screen.getByRole("button", { name: "Previous image" })).toBeDisabled();
  fireEvent.click(screen.getByRole("button", { name: "Next image" }));
  expect(screen.getByRole("img")).toHaveAttribute("src", inline);
});

it("invalidates click-time custody without a mounted gallery or an incidental store update", async () => {
  publishImageActivation(createImageActivation());
  installManagedImageRuntime();
  seedThread();
  readManagedLoopbackImageSession()!.readiness.requestRef(hostRef);
  await waitFor(() => expect(createObjectUrl).toHaveBeenCalledOnce());
  const ready = getThreadGalleryImages(threadId);
  expect(ready[1]?.src).toBe("blob:managed-image-1");
  publishImageActivation(null);
  expect(getThreadGalleryImages(threadId).map((image) => image.src)).toEqual([inline]);
  publishImageActivation(createImageActivation());
  readManagedLoopbackImageSession()!.readiness.requestRef(hostRef);
  await waitFor(() => expect(createObjectUrl).toHaveBeenCalledTimes(2));
  expect(getThreadGalleryImages(threadId)[1]?.src).toBe("blob:managed-image-2");
});

it.each(["browser", "attached Electron"])(
  "keeps %s custody separate and invalidates a ready browser cache on client replacement",
  async (surface) => {
    const managed = createImageActivation();
    publishImageActivation(managed);
    const host = installManagedImageRuntime();
    installRemoteImageRuntime(surface as "browser" | "attached Electron", host);
    // Deliberately keep concurrent managed custody to prove native shell/cache
    // presence cannot override the installed remote transport's owner.
    installManagedLoopbackImages(host);
    const browser = createImageActivation();
    setRemoteBridgeClient(browser.client);
    seedThread();
    const { result } = renderHook(() => useThreadGalleryImages(threadId));
    await waitFor(() => expect(result.current[1]?.src).toBe("blob:managed-image-1"));
    const previous = result.current;
    const replacement = createImageActivation();
    act(() => setRemoteBridgeClient(replacement.client));
    await waitFor(() => expect(result.current[1]?.src).toBe("blob:managed-image-2"));
    expect(result.current).not.toBe(previous);
    expect(getThreadGalleryImages(threadId)).toBe(result.current);
    expect(revokeObjectUrl).toHaveBeenCalledWith("blob:managed-image-1");
    expect(managed.client.fetchTicketedImageBytes).not.toHaveBeenCalled();
    const browserImages = result.current;
    act(emitManagedBackendReset);
    expect(result.current).toBe(browserImages);
    expect(revokeObjectUrl).not.toHaveBeenCalledWith("blob:managed-image-2");
  },
);

it.each([
  ["browser", true],
  ["browser", false],
  ["attached Electron", true],
  ["attached Electron", false],
] as const)(
  "preserves the %s active bridge/cache for a named projection (persisted record: %s)",
  async (surface, persisted) => {
    const managed = createImageActivation();
    publishImageActivation(managed);
    const host = installManagedImageRuntime();
    installRemoteImageRuntime(surface, host);
    const browser = createImageActivation();
    const clientFactory = vi.fn<ReturnType<typeof useRemoteServersStore.getState>["clientFactory"]>(
      () => {
        throw new Error("duplicate direct image client");
      },
    );
    useRemoteServersStore.setState({
      servers: persisted
        ? [
            {
              connectionId: "browser-owner",
              desktopId: "browser-owner",
              label: "Browser",
              endpoint: browser.endpoint,
              accessToken: "browser-access",
              scopes: ["session:read"],
              transport: { kind: "direct" },
            },
          ]
        : [],
      clientFactory,
    });
    setRemoteBridgeClient(browser.client);
    seedThread();
    const projected = projectImageFixtureThread("browser-owner", threadId);
    const { result } = renderHook(() => useThreadGalleryImages(projected.id));
    await waitFor(() => expect(result.current[1]?.src).toBe("blob:managed-image-1"));
    expect(getThreadGalleryImages(projected.id)).toBe(result.current);
    const resolvers = buildGalleryResolversFromState(useAppStore.getState(), projected.id);
    expect(resolvers.imageUrlForPath?.("/tmp/browser-path.png")).toBe("");
    // A gallery snapshot cannot start downloads during render or a click-time
    // lookup. Requests are explicit and use the same selected owner.
    expect(browser.client.fetchTicketedImageBytes).toHaveBeenCalledOnce();
    getRemoteBridgeImageReadiness()!.requestPath("/tmp/browser-path.png", "background");
    await waitFor(() =>
      expect(getRemoteBridgeImageReadiness()?.resolvePath("/tmp/browser-path.png")).toBe(
        "blob:managed-image-1",
      ),
    );
    expect(resolvers.remoteLocalImageUrl?.(toLocalFileUrl("/tmp/browser-path.png"))).toBe(
      "blob:managed-image-1",
    );
    expect(browser.client.fetchTicketedImageBytes).toHaveBeenCalledTimes(2);
    const replacement = createImageActivation();
    act(() => setRemoteBridgeClient(replacement.client));
    await waitFor(() => expect(result.current[1]?.src).toBe("blob:managed-image-2"));
    expect(getThreadGalleryImages(projected.id)).toBe(result.current);
    expect(replacement.client.fetchTicketedImageBytes).toHaveBeenCalledOnce();
    expect(clientFactory).not.toHaveBeenCalled();
    expect(managed.client.fetchTicketedImageBytes).not.toHaveBeenCalled();
  },
);

it.each(["browser", "attached Electron"] as const)(
  "keeps the %s named environment gallery on the selected child client/readiness",
  async (surface) => {
    const managed = createImageActivation();
    publishImageActivation(managed);
    const host = installManagedImageRuntime();
    installRemoteImageRuntime(surface, host);
    const environment = installImageEnvironmentProjection();
    seedThread();
    const projected = projectImageFixtureThread("image-child", threadId);
    const { result } = renderHook(() => useThreadGalleryImages(projected.id));
    await waitFor(() => expect(result.current[1]?.src).toBe("blob:managed-image-1"));
    expect(getThreadGalleryImages(projected.id)).toBe(result.current);
    expect(environment.client.imageRefUrl(hostRef)).toBe("blob:managed-image-1");
    expect(environment.createClient).toHaveBeenCalledOnce();
    expect(environment.fetch).toHaveBeenCalledOnce();
    const [url, init] = environment.fetch.mock.calls[0]!;
    expect(String(url)).toContain(environment.child.endpoint);
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer child-access");
    expect(new Headers(init?.headers).get("x-poracode-environment-authorization")).toBe(
      "Bearer parent-access",
    );
    expect(init?.certFingerprint).toBe("approved-parent-pin");
    expect(managed.client.fetchTicketedImageBytes).not.toHaveBeenCalled();
  },
);

it.each(["direct", "ssh"] as const)(
  "keeps a %s connection and equal ref key independent of managed cache/reset",
  async (kind) => {
    const managed = createImageActivation();
    publishImageActivation(managed);
    installManagedImageRuntime();
    readManagedLoopbackImageSession()!.readiness.requestRef(hostRef);
    await waitFor(() => expect(createObjectUrl).toHaveBeenCalledOnce());
    const remote = createImageActivation();
    const server: RemoteServerRecord = {
      connectionId: "remote-owner",
      desktopId: "other-host",
      label: "Remote",
      endpoint: "https://other.test/",
      accessToken: "remote-access",
      scopes: ["session:read"],
      transport:
        kind === "ssh"
          ? {
              kind,
              connection: {
                id: "11111111-1111-4111-8111-111111111111",
                label: "SSH",
                target: "host",
              },
            }
          : { kind },
    };
    const clientFactory = vi.fn<ReturnType<typeof useRemoteServersStore.getState>["clientFactory"]>(
      () => remote.client,
    );
    useRemoteServersStore.setState({ servers: [server], clientFactory });
    seedThread("project", "remote-owner");
    const { result } = renderHook(() => useThreadGalleryImages(threadId));
    await waitFor(() => expect(result.current[1]?.src).toBe("blob:managed-image-2"));
    expect(remote.client.fetchTicketedImageBytes).toHaveBeenCalledOnce();
    expect(managed.client.fetchTicketedImageBytes).toHaveBeenCalledOnce();
    const ready = result.current;
    act(emitManagedBackendReset);
    expect(result.current).toBe(ready);
    expect(getThreadGalleryImages(threadId)).toBe(ready);
    expect(revokeObjectUrl).toHaveBeenCalledWith("blob:managed-image-1");
    expect(revokeObjectUrl).not.toHaveBeenCalledWith("blob:managed-image-2");
  },
);

it.each(["", "missing-owner", null, 123])(
  "refuses %j remote ownership even with live managed and browser caches",
  (remoteServerId) => {
    const managed = createImageActivation();
    publishImageActivation(managed);
    installManagedImageRuntime();
    const browser = createImageActivation();
    setRemoteBridgeClient(browser.client);
    seedThread("project", remoteServerId as string);
    setRemoteLocalImageResolver(() => "https://poisoned.test/local");
    addLocalPathItems();
    const { result } = renderHook(() => useThreadGalleryImages(threadId));
    expect(result.current.map((image) => image.src)).toEqual([inline]);
    expect(getThreadGalleryImages(threadId)).toBe(result.current);
    expect(managed.client.fetchTicketedImageBytes).not.toHaveBeenCalled();
    expect(browser.client.fetchTicketedImageBytes).not.toHaveBeenCalled();
  },
);

it.each(["managed", "connection", "malformed"] as const)(
  "keeps an unavailable %s environment child separate from managed root custody",
  (parent) => {
    const managed = createImageActivation();
    publishImageActivation(managed);
    installManagedImageRuntime();
    const browser = createImageActivation();
    setRemoteBridgeClient(browser.client);
    const server: RemoteServerRecord = {
      connectionId: "child-owner",
      desktopId: "child-host",
      label: "Child",
      endpoint: "http://127.0.0.1:49152/api/environments/child/proxy/",
      accessToken: "child-access",
      scopes: ["session:read"],
      transport: {
        kind: "environment",
        environmentId: "11111111-1111-4111-8111-111111111111",
        childDesktopId: "child-host",
        ...(parent === "connection"
          ? { parentConnectionId: "missing-parent" }
          : { managedHostDesktopId: "unavailable-managed-parent" }),
        ...(parent === "malformed" ? { parentConnectionId: "also-present" } : {}),
      },
    };
    useRemoteServersStore.setState({ servers: [server] });
    seedThread("project", "child-owner");
    const { result } = renderHook(() => useThreadGalleryImages(threadId));
    expect(result.current.map((image) => image.src)).toEqual([inline]);
    expect(managed.client.fetchTicketedImageBytes).not.toHaveBeenCalled();
    expect(browser.client.fetchTicketedImageBytes).not.toHaveBeenCalled();
  },
);

it("preserves inline history without authority and native attachment/markdown paths", () => {
  installManagedImageRuntime();
  seedThread();
  setRemoteLocalImageResolver(() => "https://poisoned.test/local");
  addLocalPathItems();
  const { result } = renderHook(() => useThreadGalleryImages(threadId));
  expect(result.current.map((image) => image.src)).toEqual([
    `${toLocalFileUrl("/fixture/images/native.png")}?rev=markdown`,
    toLocalFileUrl("/tmp/local.png"),
    inline,
  ]);
  expect(getThreadGalleryImages(threadId)).toBe(result.current);
  expect(createObjectUrl).not.toHaveBeenCalled();
});

it("refreshes a fully-ready gallery and open lightbox on ordinary cache eviction", async () => {
  const activation = createImageActivation();
  publishImageActivation(activation);
  installManagedImageRuntime();
  seedThread();
  const slices = useAppStore.getState().runtimeItemsByIdByThread;
  const { result } = renderHook(() => useThreadGalleryImages(threadId));
  await waitFor(() => expect(result.current[1]?.src).toBe("blob:managed-image-1"));
  mountLightbox();
  act(() => openThreadGallery(result.current, result.current[1]!.src, 0, threadId));
  expect(screen.getByRole("img")).toHaveAttribute("src", "blob:managed-image-1");
  const readiness = readManagedLoopbackImageSession()!.readiness;
  vi.useFakeTimers();
  try {
    act(() => {
      for (let index = 0; index < 64; index++)
        readiness.requestRef({ ...hostRef, itemId: `pressure-${index}` });
    });
    expect(screen.getByText("1 / 2")).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("Loading…");
    await act(async () => vi.advanceTimersByTimeAsync(15_000));
    expect(screen.getByRole("img")).toHaveAttribute("src", "blob:managed-image-2");
    expect(getThreadGalleryImages(threadId)).toBe(result.current);
    expect(revokeObjectUrl).toHaveBeenCalledWith("blob:managed-image-1");
    expect(useAppStore.getState().runtimeItemsByIdByThread).toBe(slices);
    // Foreground eviction keeps its backoff, then reloads the same selection.
    expect(
      vi
        .mocked(activation.client.fetchTicketedImageBytes)
        .mock.calls.filter(([path]) => path.includes("/items/ref-only/")),
    ).toHaveLength(2);
  } finally {
    vi.useRealTimers();
  }
});

it.each(["managed", "browser", "attached Electron"] as const)(
  "keeps mounted %s images ready while a 76-reference gallery exceeds cache capacity",
  async (surface) => {
    const held = Promise.withResolvers<RemoteEnvironmentImageBytes>();
    const activation = createImageActivation(() => held.promise);
    publishImageActivation(activation);
    const host = installManagedImageRuntime();
    if (surface !== "managed") {
      installRemoteImageRuntime(surface, host);
      setRemoteBridgeClient(activation.client);
    }
    seedThread();
    const refs = Array.from({ length: 76 }, (_, index) => ({
      ...hostRef,
      itemId: `many-images-${index}`,
    }));
    const ids = refs.map((ref) => ref.itemId);
    useAppStore.setState({
      runtimeItemIdsByThread: { [threadId]: ids },
      runtimeItemsByIdByThread: {
        [threadId]: Object.fromEntries(
          refs.map((ref) => [
            ref.itemId,
            {
              id: ref.itemId,
              type: "image_view",
              state: "completed",
              streams: {},
              payload: { images: [remoteImageRef(ref)] },
            },
          ]),
        ),
      },
    });
    const readiness =
      surface === "managed"
        ? readManagedLoopbackImageSession()!.readiness
        : getRemoteBridgeImageReadiness()!;
    const { result } = renderHook(() => ({
      images: useThreadGalleryImages(threadId),
      visible: useRemoteImageRefUrl(refs[75], readiness),
    }));
    const requests = vi.mocked(activation.client.fetchTicketedImageBytes);
    expect(requests).toHaveBeenCalledTimes(4);
    expect(requests.mock.calls.every(([, signal]) => !signal.aborted)).toBe(true);
    await act(async () => held.resolve(imageBytes));
    await waitFor(() => expect(requests).toHaveBeenCalledTimes(64));
    await waitFor(() => expect(result.current.visible).toBe("blob:managed-image-1"));
    expect(result.current.images).toHaveLength(1);
    expect(revokeObjectUrl).not.toHaveBeenCalled();
    expect(
      requests.mock.calls.filter(([path]) => path.includes("/items/many-images-75/")),
    ).toHaveLength(1);

    // The oldest image was outside speculative capacity. Mounting its row
    // still loads it, while the newest mounted row keeps its resource.
    const oldest = renderHook(() => useRemoteImageRefUrl(refs[0], readiness));
    await waitFor(() => expect(oldest.result.current).toBe("blob:managed-image-1"));
    expect(requests).toHaveBeenCalledTimes(65);
    expect(result.current.visible).toBe("blob:managed-image-1");
    expect(revokeObjectUrl).not.toHaveBeenCalled();
  },
);
