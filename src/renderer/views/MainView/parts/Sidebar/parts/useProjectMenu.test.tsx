import { fireEvent, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { renderWithI18n } from "@/renderer/testUtils/i18n";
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
function Menu() {
  const menu = useProjectMenu(project, { isUnreachable: false });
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
  it.each(["Cancel", "Escape", "replacement", "membership", "confirm"])(
    "checks consent and membership on %s",
    async (way) => {
      vi.clearAllMocks();
      useAppStore.setState({
        projects: [project],
        threads: [
          { id: "a", projectId: "p" },
          { id: "b", projectId: "p", archived: true },
        ] as Thread[],
      });
      renderWithI18n(<Menu />);
      const button = screen.getByText("Ask");
      fireEvent.click(button);
      const dialog = await screen.findByRole("alertdialog", { name: "Remove Sample?" });
      expect(dialog).toHaveTextContent("This permanently deletes 2 threads.");
      expect(deleteProject).not.toHaveBeenCalled();
      if (way === "replacement")
        useAppStore.setState({ projects: [{ ...project, remoteServerId: "other" }] });
      if (way === "membership") useAppStore.setState({ threads: [] });
      if (way === "Escape") fireEvent.keyDown(dialog, { key: "Escape" });
      else
        fireEvent.click(
          screen.getByRole("button", { name: way === "Cancel" ? "Cancel" : "Remove Project" }),
        );
      await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
      expect(vi.mocked(deleteProject).mock.calls).toEqual(way === "confirm" ? [["p"]] : []);
      await waitFor(() => expect(button).toHaveFocus());
    },
  );
});
