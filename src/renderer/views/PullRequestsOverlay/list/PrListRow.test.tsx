// @vitest-environment jsdom
import { screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";
import type { PullRequestEntry } from "./prListModel";
import { PrListRow } from "./PrListRow";

const entry = {
  project: { id: "p1", name: "app" },
  summary: {
    repository: "example/app",
    headBranch: "feature/x",
    additions: 3,
    deletions: 1,
    reviewRequested: false,
    author: { login: "octocat" },
    labels: [{ name: "bug", color: "d73a4a" }, { name: "ui" }],
    pr: {
      number: 7,
      title: "Fix the renderer",
      state: "open",
      updatedAt: "2026-10-25T00:00:00Z",
    },
  },
} as unknown as PullRequestEntry;

describe("PrListRow", () => {
  it("keeps the number, author avatar and labels in the sidebar row", () => {
    render(
      <PrListRow
        entry={entry}
        selected={false}
        showRepository={false}
        onOpen={vi.fn<() => void>()}
      />,
    );
    const row = screen.getByRole("button", { name: /Fix the renderer/ });
    expect(row).toHaveTextContent("#7");
    expect(row).toHaveTextContent("octocat");
    expect(screen.getByText("o")).toBeInTheDocument();
    expect(screen.getByTitle("bug")).toBeInTheDocument();
    expect(screen.getByTitle("ui")).toBeInTheDocument();
  });

  it("shows the queued position pill and stack pill when present", () => {
    const queuedEntry = {
      ...entry,
      summary: {
        ...entry.summary,
        pr: {
          ...entry.summary.pr,
          isInMergeQueue: true,
          mergeQueue: { state: "QUEUED", position: 2 },
        },
      },
    } as unknown as PullRequestEntry;

    render(
      <PrListRow
        entry={queuedEntry}
        selected={false}
        showRepository={false}
        stackPosition={{ position: 1, size: 3 }}
        onOpen={vi.fn<() => void>()}
      />,
    );

    expect(screen.getByText("Queued #2")).toBeInTheDocument();
    expect(screen.getByText("Stack 1/3")).toBeInTheDocument();
  });
});
