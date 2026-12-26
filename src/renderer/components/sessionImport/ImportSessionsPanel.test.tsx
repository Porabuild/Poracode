import { fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ImportableSession,
  ListImportableSessionsPayload,
  Project,
  Thread,
} from "@/shared/contracts";
import { useAppStore } from "@/renderer/state/appStore";
import { usePanelStore } from "@/renderer/state/panelStore";
import { useRemoteServersStore } from "@/renderer/state/remoteServersStore";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";
import { ImportSessionsPanel } from "./ImportSessionsPanel";
import { clearSessionImportCache } from "./sessionImportCache";

const scan = vi.hoisted(() => ({
  list: (_payload: unknown): Promise<unknown> => Promise.reject(new Error("no scanner")),
}));
const openThreadMock = vi.hoisted(() => vi.fn<(threadId: string, options?: unknown) => void>());

vi.mock("@/renderer/bridge", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/renderer/bridge")>()),
  isWindows: () => false,
  readBridge: () => ({ listImportableSessions: (payload: unknown) => scan.list(payload) }),
}));

vi.mock("@/renderer/actions/threadActions", () => ({
  openThread: openThreadMock,
}));

const FIXTURE_SESSIONS: ImportableSession[] = [
  {
    id: "codex:019a0bc7-0000-0000-0000-00000000000a",
    agentKind: "codex",
    providerSessionId: "019a0bc7-0000-0000-0000-00000000000a",
    path: "/fixture/sessions/019a0bc7-0000-0000-0000-00000000000a.jsonl",
    preview: "Find the violet lantern",
    cwd: "/repo/alpha",
    cwdExists: true,
    updatedAt: "2026-09-29T01:00:00.000Z",
  },
  {
    id: "codex:019a0bc7-0000-0000-0000-00000000000b",
    agentKind: "codex",
    providerSessionId: "019a0bc7-0000-0000-0000-00000000000b",
    path: "/fixture/sessions/019a0bc7-0000-0000-0000-00000000000b.jsonl",
    preview: "Rename the button",
    cwd: "/repo/beta",
    cwdExists: true,
    updatedAt: "2026-09-29T00:59:00.000Z",
  },
];

function makeProject(id: string, name: string): Project {
  return {
    id,
    name,
    location: { kind: "posix", path: `/repo/${name.toLowerCase()}` },
    createdAt: "2026-09-01T00:00:00.000Z",
  };
}

function makeImportedThread(session: ImportableSession): Thread {
  return {
    id: "thread-imported-1",
    projectId: "proj-1",
    title: session.preview,
    agentKind: session.agentKind,
    config: {
      model: "gpt-5.4",
      importedFrom: { path: session.path, importedAt: "2026-09-29T02:00:00.000Z" },
    },
    status: "inactive",
    attention: "none",
    canResumeWithConfig: true,
    sessionRef: {
      providerSessionId: session.providerSessionId,
      discoveredAt: "2026-09-29T02:00:00.000Z",
    },
    archived: false,
    done: false,
    starred: false,
    presentationMode: "gui",
    createdAt: "2026-09-29T02:00:00.000Z",
    updatedAt: "2026-09-29T02:00:00.000Z",
  };
}

beforeEach(() => {
  clearSessionImportCache();
  openThreadMock.mockReset();
  scan.list = vi.fn<(payload: unknown) => Promise<unknown>>(async (raw) => {
    const payload = (raw ?? {}) as ListImportableSessionsPayload;
    const query = payload.query?.trim().toLowerCase() ?? "";
    const sessions = query
      ? FIXTURE_SESSIONS.filter(
          (session) =>
            session.preview.toLowerCase().includes(query) ||
            (session.cwd ?? "").toLowerCase().includes(query),
        )
      : FIXTURE_SESSIONS;
    return {
      sessions,
      facets: { agentKinds: ["codex"], folders: ["/repo/alpha", "/repo/beta"] },
      truncated: false,
    };
  });
});

const originalWithClient = useRemoteServersStore.getState().withClient;

afterEach(() => {
  clearSessionImportCache();
  useAppStore.setState({ threads: [], projects: [] });
  useRemoteServersStore.setState({ withClient: originalWithClient });
});

describe("ImportSessionsPanel", () => {
  it("filters locally without extra host RPCs when the unfiltered listing is complete", async () => {
    render(<ImportSessionsPanel />);
    await screen.findByText("Find the violet lantern");
    expect(scan.list).toHaveBeenCalledTimes(1);

    fireEvent.change(screen.getByLabelText("Search sessions"), { target: { value: "violet" } });
    expect(screen.queryByText("Rename the button")).toBeNull();
    expect(screen.getByText("Find the violet lantern")).toBeInTheDocument();

    const match = screen.getByRole("checkbox", { name: "Find the violet lantern" });
    expect(match).not.toBeDisabled();
    fireEvent.click(match);
    expect(screen.getByRole("button", { name: "Import 1 session" })).not.toBeDisabled();
    // Complete host listing needs no extra host round-trip for filtering.
    expect(scan.list).toHaveBeenCalledTimes(1);
  });

  it("keeps a preview-text match after the debounced rescan on a truncated host", async () => {
    scan.list = vi.fn<(payload: unknown) => Promise<unknown>>(async (raw) => {
      const payload = (raw ?? {}) as ListImportableSessionsPayload;
      const query = payload.query?.trim().toLowerCase() ?? "";
      const sessions = query
        ? FIXTURE_SESSIONS.filter(
            (session) =>
              session.preview.toLowerCase().includes(query) ||
              (session.cwd ?? "").toLowerCase().includes(query),
          )
        : FIXTURE_SESSIONS;
      return {
        sessions,
        facets: { agentKinds: ["codex"], folders: ["/repo/alpha", "/repo/beta"] },
        truncated: !query,
      };
    });

    render(<ImportSessionsPanel />);
    await screen.findByText("Find the violet lantern");

    fireEvent.change(screen.getByLabelText("Search sessions"), { target: { value: "violet" } });
    expect(screen.queryByText("Rename the button")).toBeNull();

    // The rescan for the debounced query replaces the list with the server's
    // answer; the match must survive it and stay selectable.
    await waitFor(() => expect(scan.list).toHaveBeenCalledWith({ query: "violet" }), {
      timeout: 3000,
    });
    await waitFor(() => expect(screen.getByRole("list")).toHaveAttribute("aria-busy", "false"));
    const match = screen.getByRole("checkbox", { name: "Find the violet lantern" });
    expect(match).not.toBeDisabled();
    fireEvent.click(match);
    expect(screen.getByRole("button", { name: "Import 1 session" })).not.toBeDisabled();
  });

  it("renders cached sessions immediately on remount while refreshing in the background", async () => {
    const first = render(<ImportSessionsPanel />);
    await screen.findByText("Find the violet lantern");
    first.unmount();

    let resolveRefresh!: (value: unknown) => void;
    scan.list = vi.fn<() => Promise<unknown>>(
      () =>
        new Promise((resolve) => {
          resolveRefresh = resolve;
        }),
    );

    render(<ImportSessionsPanel />);
    // Cached session is immediately visible before the background refresh resolves.
    expect(screen.getByText("Find the violet lantern")).toBeInTheDocument();

    resolveRefresh({
      sessions: FIXTURE_SESSIONS,
      facets: { agentKinds: ["codex"], folders: ["/repo/alpha", "/repo/beta"] },
      truncated: false,
    });
    await waitFor(() => expect(screen.getByRole("list")).toHaveAttribute("aria-busy", "false"));
  });

  it("shows the fallback project selector only when a visible session has a missing folder", async () => {
    useAppStore.setState({ projects: [makeProject("proj-1", "Workspace")] });
    const first = render(<ImportSessionsPanel />);
    await screen.findByText("Find the violet lantern");
    expect(screen.queryByText("Missing folder destination")).toBeNull();
    first.unmount();

    clearSessionImportCache();
    scan.list = vi.fn<() => Promise<unknown>>(async () => ({
      sessions: [{ ...FIXTURE_SESSIONS[0]!, cwdExists: false }],
      facets: { agentKinds: ["codex"], folders: ["/repo/alpha"] },
      truncated: false,
    }));

    render(<ImportSessionsPanel />);
    expect(await screen.findByText("Missing folder destination")).toBeInTheDocument();
    expect(screen.getByText("Folder missing")).toBeInTheDocument();
  });

  it("supports hiding already-imported sessions and opening an imported thread", async () => {
    const closeSettings = vi.fn<() => void>();
    usePanelStore.setState({ closeSettings });
    useAppStore.setState({ threads: [makeImportedThread(FIXTURE_SESSIONS[0]!)] });

    render(<ImportSessionsPanel />);
    await screen.findByText("Find the violet lantern");

    const openBtn = screen.getByRole("button", { name: "Open Find the violet lantern" });
    fireEvent.click(openBtn);
    expect(closeSettings).toHaveBeenCalledTimes(1);
    expect(openThreadMock).toHaveBeenCalledWith("thread-imported-1", { switchWorkspace: true });

    fireEvent.click(screen.getByRole("button", { name: "Hide imported" }));
    expect(screen.queryByText("Find the violet lantern")).toBeNull();
    expect(screen.getByText("Rename the button")).toBeInTheDocument();
  });

  it("shows an error alert with retry when the initial scan fails", async () => {
    scan.list = vi
      .fn<() => Promise<unknown>>()
      .mockRejectedValueOnce(new Error("disk unavailable"))
      .mockResolvedValueOnce({
        sessions: FIXTURE_SESSIONS,
        facets: { agentKinds: ["codex"], folders: ["/repo/alpha", "/repo/beta"] },
        truncated: false,
      });

    render(<ImportSessionsPanel />);
    expect(await screen.findByText("disk unavailable")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("Find the violet lantern")).toBeInTheDocument();
  });

  it("lists sessions through the selected paired host", async () => {
    const callRemoteProcedure = vi.fn<
      (
        procedure: string,
        payload: unknown,
      ) => Promise<{
        sessions: never[];
        facets: { agentKinds: never[]; folders: never[] };
        truncated: boolean;
      }>
    >(async () => ({
      sessions: [],
      facets: { agentKinds: [], folders: [] },
      truncated: false,
    }));
    useRemoteServersStore.setState({
      withClient: async (key, run) => {
        expect(key).toBe("remote-mac");
        return run({ callRemoteProcedure } as never);
      },
    });

    render(<ImportSessionsPanel connectionKey="remote-mac" />);

    expect(await screen.findByText("No importable sessions found on this computer.")).toBeTruthy();
    expect(callRemoteProcedure).toHaveBeenCalledWith("listImportableSessions", {});
    expect(scan.list).not.toHaveBeenCalled();
  });

  it("scopes selection counts and import availability strictly to visible rows", async () => {
    render(<ImportSessionsPanel />);
    await screen.findByText("Rename the button");

    fireEvent.click(screen.getByRole("checkbox", { name: "Rename the button" }));
    expect(screen.getByRole("button", { name: "Import 1 session" })).not.toBeDisabled();

    // Filtering out the checked session drops it from active selection counts.
    fireEvent.change(screen.getByLabelText("Search sessions"), { target: { value: "violet" } });
    expect(screen.queryByRole("button", { name: "Import 1 session" })).toBeNull();
    expect(screen.getByRole("button", { name: "Import" })).toBeDisabled();
  });

  it("isolates SWR cache per connectionKey when switching hosts in place", async () => {
    const hostA = vi.fn<() => Promise<unknown>>(async () => ({
      sessions: [FIXTURE_SESSIONS[0]!],
      facets: { agentKinds: ["codex"], folders: ["/repo/alpha"] },
      truncated: false,
    }));
    const hostB = vi.fn<() => Promise<unknown>>(async () => ({
      sessions: [FIXTURE_SESSIONS[1]!],
      facets: { agentKinds: ["codex"], folders: ["/repo/beta"] },
      truncated: false,
    }));
    useRemoteServersStore.setState({
      withClient: async (key, run) =>
        run({ callRemoteProcedure: key === "host-a" ? hostA : hostB } as never),
    });

    const view = render(<ImportSessionsPanel connectionKey="host-a" />);
    expect(await screen.findByText("Find the violet lantern")).toBeInTheDocument();

    view.rerender(<ImportSessionsPanel connectionKey="host-b" />);
    expect(screen.queryByText("Find the violet lantern")).toBeNull();
    expect(await screen.findByText("Rename the button")).toBeInTheDocument();
  });

  it("keeps Hide imported visible while toggled on even when a filter matches zero imported rows", async () => {
    useAppStore.setState({ threads: [makeImportedThread(FIXTURE_SESSIONS[0]!)] });
    render(<ImportSessionsPanel />);
    await screen.findByText("Find the violet lantern");

    fireEvent.click(screen.getByRole("button", { name: "Hide imported" }));
    fireEvent.change(screen.getByLabelText("Search sessions"), { target: { value: "button" } });
    expect(screen.getByRole("button", { name: "Hide imported" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
  });

  it("keeps a complete host unfiltered on Refresh so local filtering remains active", async () => {
    render(<ImportSessionsPanel />);
    await screen.findByText("Find the violet lantern");

    fireEvent.change(screen.getByLabelText("Search sessions"), { target: { value: "violet" } });
    fireEvent.click(screen.getByRole("button", { name: "Refresh sessions" }));

    await waitFor(() => expect(scan.list).toHaveBeenCalledTimes(2));
    expect(scan.list).toHaveBeenLastCalledWith({});
    expect(screen.getByText("Find the violet lantern")).toBeInTheDocument();
    expect(screen.queryByText("Rename the button")).toBeNull();
  });
});
