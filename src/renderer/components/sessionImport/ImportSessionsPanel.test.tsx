import { fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ImportableSession, ListImportableSessionsPayload } from "@/shared/contracts";
import { useAppStore } from "@/renderer/state/appStore";
import { useRemoteServersStore } from "@/renderer/state/remoteServersStore";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";
import { ImportSessionsPanel } from "./ImportSessionsPanel";

const scan = vi.hoisted(() => ({
  list: (_payload: unknown): Promise<unknown> => Promise.reject(new Error("no scanner")),
}));

vi.mock("@/renderer/bridge", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/renderer/bridge")>()),
  isWindows: () => false,
  readBridge: () => ({ listImportableSessions: (payload: unknown) => scan.list(payload) }),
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

beforeEach(() => {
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
  useAppStore.setState({ threads: [], projects: [] });
  useRemoteServersStore.setState({ withClient: originalWithClient });
});

describe("ImportSessionsPanel", () => {
  it("keeps a preview-text match after the debounced rescan", async () => {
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
});
