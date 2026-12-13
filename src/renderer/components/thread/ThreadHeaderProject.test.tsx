import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useAppStore } from "@/renderer/state/appStore";
import { AppProvider } from "@/renderer/components/ui/provider";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";
import { ThreadHeaderProject } from "./ThreadHeaderProject";

const actions = vi.hoisted(() => ({
  openNewThread: vi.fn<(projectId?: string) => void>(),
  openInMainWindowFromThread: vi.fn<(navigation: { kind: "project-draft" }) => boolean>(),
  switchWorkspaceForProject: vi.fn<(projectId: string) => void>(),
}));

vi.mock("@/renderer/actions/threadActions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/renderer/actions/threadActions")>()),
  openNewThread: actions.openNewThread,
}));
vi.mock("@/renderer/actions/threadWindowActions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/renderer/actions/threadWindowActions")>()),
  openInMainWindowFromThread: actions.openInMainWindowFromThread,
}));
vi.mock("@/renderer/actions/workspaceActions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/renderer/actions/workspaceActions")>()),
  switchWorkspaceForProject: actions.switchWorkspaceForProject,
}));

const PROJECT_ID = "remote:desktop-1:project:p1";
const PROJECT_NAME = "A project with a long name";

function renderProject(options: { projectName?: string; isWsl?: boolean } = {}) {
  return render(
    <AppProvider>
      <ThreadHeaderProject
        projectId={PROJECT_ID}
        {...(options.projectName !== undefined ? { projectName: options.projectName } : {})}
        {...(options.isWsl ? { isWsl: true } : {})}
      />
    </AppProvider>,
  );
}

function projectButton() {
  return screen.getByRole("button", { name: `New thread in ${PROJECT_NAME}` });
}

beforeEach(() => {
  actions.openNewThread.mockReset();
  actions.openInMainWindowFromThread.mockReset().mockReturnValue(false);
  actions.switchWorkspaceForProject.mockReset();
});

describe("ThreadHeaderProject", () => {
  it("selects the scoped project's workspace before starting its draft", () => {
    renderProject({ projectName: PROJECT_NAME });

    fireEvent.click(screen.getByRole("button", { name: `New thread in ${PROJECT_NAME}` }));

    expect(actions.openInMainWindowFromThread).toHaveBeenCalledExactlyOnceWith({
      kind: "project-draft",
    });
    expect(actions.switchWorkspaceForProject).toHaveBeenCalledExactlyOnceWith(PROJECT_ID);
    expect(actions.openNewThread).toHaveBeenCalledExactlyOnceWith(PROJECT_ID);
    // The sidebar must already show the project's workspace when the draft opens.
    expect(actions.switchWorkspaceForProject.mock.invocationCallOrder[0]).toBeLessThan(
      actions.openNewThread.mock.invocationCallOrder[0]!,
    );
  });

  it("forwards only the project-draft kind from a detached window", () => {
    actions.openInMainWindowFromThread.mockReturnValue(true);
    renderProject({ projectName: PROJECT_NAME });

    fireEvent.click(screen.getByRole("button", { name: `New thread in ${PROJECT_NAME}` }));

    expect(actions.openInMainWindowFromThread).toHaveBeenCalledExactlyOnceWith({
      kind: "project-draft",
    });
    expect(actions.switchWorkspaceForProject).not.toHaveBeenCalled();
    expect(actions.openNewThread).not.toHaveBeenCalled();
  });

  it("is keyboard operable", () => {
    renderProject({ projectName: PROJECT_NAME });
    const button = screen.getByRole("button", { name: `New thread in ${PROJECT_NAME}` });

    button.focus();
    fireEvent.keyDown(button, { key: "Enter", code: "Enter" });
    fireEvent.keyUp(button, { key: "Enter", code: "Enter" });

    expect(actions.openNewThread).toHaveBeenCalledExactlyOnceWith(PROJECT_ID);
  });

  it("reveals the localized new-thread hint on hover", async () => {
    renderProject({ projectName: PROJECT_NAME });
    const button = projectButton();
    expect(button.closest('[data-slot="tooltip-trigger"]')).toBeNull();
    fireEvent.pointerMove(document.body, { pointerType: "mouse" });
    fireEvent.pointerEnter(button, { pointerType: "mouse" });

    const tooltip = await screen.findByRole("tooltip");
    expect(tooltip).toHaveTextContent(`New thread in ${PROJECT_NAME}`);
  });

  it("reveals the hint on keyboard focus and dismisses it with Escape", async () => {
    renderProject({ projectName: PROJECT_NAME });
    const button = projectButton();
    fireEvent.keyDown(document.body, { key: "Tab" });
    act(() => button.focus());

    const tooltip = await screen.findByRole("tooltip");
    expect(tooltip).toHaveTextContent(`New thread in ${PROJECT_NAME}`);
    expect(document.activeElement).toBe(button);
    expect(button).toHaveAttribute("aria-label", `New thread in ${PROJECT_NAME}`);

    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("tooltip")).toBeNull());
    expect(document.activeElement).toBe(button);
  });

  it("collapses the visible name to a 24px avatar in narrow headers", () => {
    renderProject({ projectName: PROJECT_NAME });
    const button = projectButton();
    const name = within(button).getByText(PROJECT_NAME);

    expect(button.className).toContain("@max-[400px]:w-6");
    expect(button.className).toContain("@max-[400px]:max-w-6");
    expect(name.className).toContain("@max-[400px]:hidden");
    expect(button).toHaveAttribute("aria-label", `New thread in ${PROJECT_NAME}`);
    expect(button.querySelector("[data-project-monogram]")).not.toBeNull();
  });

  it("renders a host-cached project icon image and opens the project context menu on right-click", async () => {
    const dataUrl =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
    useAppStore.setState({
      projects: [
        {
          id: PROJECT_ID,
          name: PROJECT_NAME,
          iconDataUrl: dataUrl,
          location: { kind: "posix", path: "/workspace/demo" },
          createdAt: "2026-01-01T00:00:00.000Z",
        },
      ],
    });
    try {
      renderProject({ projectName: PROJECT_NAME });
      const button = projectButton();
      const img = button.querySelector("img");
      expect(img).not.toBeNull();
      expect(img?.getAttribute("src")).toBe(dataUrl);

      fireEvent.contextMenu(button, { clientX: 80, clientY: 24 });
      expect(await screen.findByRole("menu")).toBeInTheDocument();
    } finally {
      useAppStore.setState({ projects: [] });
    }
  });

  it("keeps the WSL indicator when there is no project name", () => {
    const { container } = renderProject({ isWsl: true });

    expect(screen.queryByRole("button")).toBeNull();
    expect(container.querySelector("svg text")).toHaveTextContent("WSL");
  });
});
