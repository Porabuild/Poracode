import { fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RemoteServerRecord } from "@/renderer/state/remoteServers/types";
import { usePanelStore } from "@/renderer/state/panelStore";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";

const mocks = vi.hoisted(() => ({
  addRemoteExistingProject: vi.fn<(connectionKey: string, path: string) => Promise<void>>(),
  remote: {
    servers: [] as RemoteServerRecord[],
    browseHostDirectory: vi.fn<(desktopId: string, path: string) => Promise<unknown>>(),
  },
}));

vi.mock("@/renderer/actions/createProjectActions", () => ({
  addRemoteExistingProject: mocks.addRemoteExistingProject,
}));
vi.mock("@/renderer/state/remoteServersStore", () => ({
  useRemoteServersStore: (selector: (state: typeof mocks.remote) => unknown) =>
    selector(mocks.remote),
}));

import { AddRemoteFolderModal } from "./AddRemoteFolderModal";

describe("AddRemoteFolderModal", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.addRemoteExistingProject.mockResolvedValue(undefined);
    mocks.remote.servers = [
      {
        desktopId: "mac",
        label: "Poracode on MacBook",
        endpoint: "http://mac.test/",
        accessToken: "token",
        scopes: ["projects:manage"],
      },
    ];
    mocks.remote.browseHostDirectory.mockResolvedValue({
      path: "/Users/me/code",
      parentPath: "/Users/me",
      homePath: "/Users/me",
      entries: [],
      truncated: false,
    });
    usePanelStore.setState({ remoteFolderPickerConnectionKey: null });
  });
  afterEach(() => usePanelStore.setState({ remoteFolderPickerConnectionKey: null }));

  it("renders nothing until a paired machine is chosen", () => {
    render(<AddRemoteFolderModal />);

    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(mocks.remote.browseHostDirectory).not.toHaveBeenCalled();
  });

  it("browses the chosen machine and registers the picked folder there", async () => {
    usePanelStore.setState({ remoteFolderPickerConnectionKey: "mac" });
    render(<AddRemoteFolderModal />);

    expect(await screen.findByText("Choose a folder on MacBook")).toBeInTheDocument();
    await waitFor(() => expect(mocks.remote.browseHostDirectory).toHaveBeenCalledWith("mac", ""));
    const useFolder = await screen.findByRole("button", { name: "Use this folder" });
    await waitFor(() => expect(useFolder).toBeEnabled());
    fireEvent.click(useFolder);

    expect(mocks.addRemoteExistingProject).toHaveBeenCalledWith("mac", "/Users/me/code");
    expect(usePanelStore.getState().remoteFolderPickerConnectionKey).toBeNull();
  });

  it("closes without registering anything when cancelled", async () => {
    usePanelStore.setState({ remoteFolderPickerConnectionKey: "mac" });
    render(<AddRemoteFolderModal />);

    fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));

    expect(usePanelStore.getState().remoteFolderPickerConnectionKey).toBeNull();
    expect(mocks.addRemoteExistingProject).not.toHaveBeenCalled();
  });

  it("searches the listed folders and opens the first match with Enter", async () => {
    const folder = (path: string) => ({
      name: path.split("/").at(-1)!,
      path,
      type: "directory" as const,
    });
    mocks.remote.browseHostDirectory.mockImplementation(async (_desktopId, path) => ({
      path: path || "/Users/me",
      parentPath: "/Users",
      homePath: "/Users/me",
      entries: path
        ? []
        : [folder("/Users/me/.docker"), folder("/Users/me/Documents"), folder("/Users/me/work")],
      truncated: false,
    }));
    usePanelStore.setState({ remoteFolderPickerConnectionKey: "mac" });
    render(<AddRemoteFolderModal />);

    await screen.findByRole("button", { name: "work" });
    const search = screen.getByRole("searchbox", { name: "Search this folder" });
    fireEvent.change(search, { target: { value: "DOC" } });
    expect(screen.queryByRole("button", { name: "work" })).not.toBeInTheDocument();
    // Hidden folders sort after the ones people usually pick.
    fireEvent.keyDown(search, { key: "Enter" });

    await waitFor(() =>
      expect(mocks.remote.browseHostDirectory).toHaveBeenLastCalledWith(
        "mac",
        "/Users/me/Documents",
      ),
    );
    expect(await screen.findByText("This folder is empty.")).toBeInTheDocument();
    expect(search).toHaveValue("");
  });

  it("cannot choose a folder that failed to open and recovers to the listed one", async () => {
    const listed = {
      path: "/Users/me",
      parentPath: "/Users",
      homePath: "/Users/me",
      entries: [{ name: "private", path: "/Users/me/private", type: "directory" }],
      truncated: false,
    };
    mocks.remote.browseHostDirectory.mockImplementation(async (_desktopId, path) => {
      if (path === "/Users/me/private") throw new Error("Permission denied");
      return listed;
    });
    usePanelStore.setState({ remoteFolderPickerConnectionKey: "mac" });
    render(<AddRemoteFolderModal />);

    const row = await screen.findByRole("button", { name: "private" });
    row.focus();
    fireEvent.click(row);
    // The opened row is disabled and replaced, so focus must not stay on it.
    expect(document.activeElement).not.toBe(row);
    expect(screen.getByRole("dialog")).toContainElement(document.activeElement as HTMLElement);
    expect(await screen.findByRole("alert")).toHaveTextContent("Permission denied");
    expect(screen.getByRole("button", { name: "Use this folder" })).toBeDisabled();

    fireEvent.click(screen.getByRole("button", { name: "Up one level" }));
    expect(await screen.findByRole("button", { name: "private" })).toBeEnabled();
    expect(mocks.remote.browseHostDirectory).toHaveBeenLastCalledWith("mac", "/Users/me");
    expect(screen.getByRole("button", { name: "Use this folder" })).toBeEnabled();

    // The row that had focus is gone, yet Escape still reaches the dialog.
    expect(row).not.toBeInTheDocument();
    expect(screen.getByRole("dialog")).toContainElement(document.activeElement as HTMLElement);
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await waitFor(() =>
      expect(usePanelStore.getState().remoteFolderPickerConnectionKey).toBeNull(),
    );
  });
});
