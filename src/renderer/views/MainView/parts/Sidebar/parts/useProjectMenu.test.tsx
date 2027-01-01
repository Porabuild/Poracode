import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderWithI18n } from "@/renderer/testUtils/i18n";
import { useRemoteServersStore } from "@/renderer/state/remoteServersStore";
import { dynamicActivate } from "@/renderer/i18n/i18n";
import { toast } from "@heroui/react";
import { useAppStore } from "@/renderer/state/appStore";
import { deleteProject } from "@/renderer/actions/projectActions";
import type { Project, Thread } from "@/shared/contracts";
import { ProjectRemovalDialog, useProjectMenu } from "./useProjectMenu";

vi.mock("@/renderer/actions/projectActions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/renderer/actions/projectActions")>()),
  deleteProject: vi.fn<typeof deleteProject>(),
}));

const project: Project = {
  id: "p",
  name: "Sample",
  createdAt: "2026-01-01",
  location: { kind: "posix", path: "/repo" },
};
function Menu({ target = project }: { target?: Project }) {
  const menu = useProjectMenu(target, { isUnreachable: false });
  return (
    <>
      <button
        type="button"
        onClick={(e) => menu.onAction("remove-project", undefined, e.currentTarget)}
      >
        Ask
      </button>
      <ProjectRemovalDialog />
    </>
  );
}

describe("Remove Project", () => {
  const prior = useAppStore.getState();
  const remote = useRemoteServersStore.getState();
  beforeEach(() => {
    vi.clearAllMocks();
    useAppStore.setState({
      projects: [project],
      threads: [
        { id: "a", projectId: "p" },
        { id: "b", projectId: "p", archived: true },
      ] as Thread[],
    });
  });
  afterEach(() => {
    cleanup();
    useAppStore.setState(prior, true);
    useRemoteServersStore.setState(remote, true);
    vi.restoreAllMocks();
  });
  function ask(target = project) {
    const view = renderWithI18n(<Menu target={target} />);
    const trigger = screen.getByText("Ask");
    fireEvent.click(trigger);
    const dialog = screen.getByRole("alertdialog", { name: "Remove Sample?" });
    expect(deleteProject).not.toHaveBeenCalled();
    return { view, trigger, dialog };
  }
  async function dismissed() {
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  }
  it.each(["Cancel", "Escape"])("returns focus on %s", async (way) => {
    const { trigger, dialog } = ask();
    if (way === "Escape") fireEvent.keyDown(dialog, { key: "Escape" });
    else fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await dismissed();
    expect(deleteProject).not.toHaveBeenCalled();
    await waitFor(() => expect(trigger).toHaveFocus());
  });
  it("counts archived threads and removes the unchanged project once", () => {
    expect(ask().dialog).toHaveTextContent("This permanently deletes 2 threads.");
    fireEvent.click(screen.getByRole("button", { name: "Remove Project" }));
    expect(deleteProject).toHaveBeenCalledExactlyOnceWith("p");
  });
  it("clears consent on unmount and describes empty projects", () => {
    useAppStore.setState({ threads: [] });
    const { view, dialog } = ask();
    expect(dialog).toHaveTextContent("This removes the project from Poracode.");
    view.unmount();
    renderWithI18n(<Menu />);
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });
  it.each(["membership", "replacement", "removed"])(
    "dismisses on %s without waiting for confirmation",
    async (way) => {
      ask();
      act(() => {
        if (way === "membership")
          useAppStore.setState({
            threads: [
              { id: "a", projectId: "p" },
              { id: "c", projectId: "p" },
            ] as Thread[],
          });
        else
          useAppStore.setState({
            projects: way === "removed" ? [] : [{ ...project, remoteServerId: "other" }],
          });
      });
      await dismissed();
      expect(deleteProject).not.toHaveBeenCalled();
    },
  );
  it("invalidates consent when the paired host disconnects", async () => {
    const target = { ...project, remoteServerId: "desktop", remoteId: "remote" };
    useAppStore.setState({ projects: [target] });
    useRemoteServersStore.setState({
      runtime: { desktop: { status: "online", projects: [], threads: [] } },
    });
    ask(target);
    act(() => {
      useRemoteServersStore.setState({ runtime: {} });
    });
    await dismissed();
    expect(deleteProject).not.toHaveBeenCalled();
  });
  it.each([
    ["ru", "треда"],
    ["uk", "треди"],
    ["zh-CN", "线程"],
    ["pt-BR", "tópicos"],
    ["vi", "luồng"],
    ["tr", "konu"],
  ] as const)("uses the product term for threads in %s", async (locale, term) => {
    await dynamicActivate(locale);
    try {
      const view = renderWithI18n(<Menu />);
      fireEvent.click(screen.getByText("Ask"));
      expect(screen.getByRole("alertdialog")).toHaveTextContent(term);
      view.unmount();
    } finally {
      await dynamicActivate("en");
    }
  });
  it("reports a membership race during confirmation", async () => {
    const danger = vi.spyOn(toast, "danger");
    ask();
    const confirm = screen.getByRole("button", { name: "Remove Project" });
    act(() => {
      useAppStore.setState({ threads: [] });
      fireEvent.click(confirm);
    });
    await dismissed();
    expect(deleteProject).not.toHaveBeenCalled();
    expect(danger).toHaveBeenCalledOnce();
  });
});
