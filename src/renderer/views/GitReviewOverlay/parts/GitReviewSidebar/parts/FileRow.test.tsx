import { fireEvent, screen, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";
import { FileRow } from "./FileRow";
import { revertChanges } from "./revertChanges";

vi.mock("./revertChanges", () => ({ revertChanges: vi.fn<typeof revertChanges>() }));
vi.mock("@/renderer/state/gitSelectors", () => ({
  useGitFile: () => ({
    path: "hello.txt",
    status: "M",
    staged: false,
    insertions: 1,
    deletions: 0,
  }),
}));

async function dismissRevert() {
  render(
    <FileRow
      path="hello.txt"
      project={{ id: "p", name: "P", createdAt: "", location: { kind: "posix", path: "/repo" } }}
      isSelected={false}
      onSelect={() => {}}
      onRefresh={() => {}}
      storeKey="p"
      isWorktree={false}
      worktreePath={undefined}
      worktreeBranch={undefined}
    />,
  );
  const trigger = screen.getByTitle("Revert changes");
  fireEvent.click(trigger);
  const confirm = await screen.findByRole("button", { name: "Revert" });
  confirm.focus();
  fireEvent.keyDown(confirm, { key: "Escape" });
  return trigger;
}

it("restores the revert action after Escape without editing the file", async () => {
  const trigger = await dismissRevert();
  await waitFor(() => expect(trigger).toHaveFocus());
  expect(screen.queryByRole("alertdialog")).toBeNull();
  expect(revertChanges).not.toHaveBeenCalled();
});

it("leaves focus on an input reached before the restore frame", async () => {
  render(<input aria-label="Next field" />);
  await dismissRevert();
  const next = screen.getByRole("textbox", { name: "Next field" });
  next.focus();
  await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  expect(next).toHaveFocus();
  expect(revertChanges).not.toHaveBeenCalled();
});
