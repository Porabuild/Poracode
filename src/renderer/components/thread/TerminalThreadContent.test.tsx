import { act, fireEvent, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { Thread } from "@/shared/contracts";
import { useAppStore } from "@/renderer/state/appStore";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";
import { TerminalThreadContent } from "./TerminalThreadContent";

vi.mock("@/renderer/state/useThread", () => ({ useThread: () => undefined }));
vi.mock("./TerminalPane", () => ({ TerminalPane: () => null }));
vi.mock("./ThreadComposerSection", () => ({ ThreadComposerSection: () => null }));

describe("TerminalThreadContent notices", () => {
  it("shows a host warning outside the composer until it is dismissed", () => {
    render(
      <TerminalThreadContent
        threadId="terminal-1"
        fallbackThread={{ id: "terminal-1", status: "idle" } as Thread}
        agentStatus={undefined}
        projectLocation={{ kind: "posix", path: "/repo" }}
        paneCount={1}
        terminalPaneRef={{ current: null }}
        onTerminalResize={() => undefined}
      />,
    );
    expect(screen.queryByText("A server was left out.")).toBeNull();

    act(() =>
      useAppStore.getState().applyRuntimeEvent("terminal-1", {
        type: "warning",
        threadId: "terminal-1",
        message: "A server was left out.",
        presentation: "notice",
      }),
    );
    expect(screen.getByText("A server was left out.")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Dismiss warning" }));
    expect(screen.queryByText("A server was left out.")).toBeNull();
  });
});
