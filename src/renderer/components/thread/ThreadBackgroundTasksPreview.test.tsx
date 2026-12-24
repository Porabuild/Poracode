import { screen } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";
import { useAppStore } from "@/renderer/state/appStore";
import { ThreadBackgroundTasksPreview } from "./ThreadBackgroundTasksPreview";

function seedTasks(count: number) {
  useAppStore.setState({
    runtimeBackgroundTasksByThread: {
      "thread-1": Array.from({ length: count }, (_, index) => ({
        taskId: `task-${index}`,
        kind: "command" as const,
        description: `Task ${index + 1}`,
      })),
    },
  });
}

describe("ThreadBackgroundTasksPreview", () => {
  beforeEach(() => {
    useAppStore.setState({ runtimeBackgroundTasksByThread: {} });
  });

  it("lists every task up to the limit", () => {
    seedTasks(8);
    render(<ThreadBackgroundTasksPreview threadId="thread-1" />);
    expect(screen.getAllByRole("listitem")).toHaveLength(8);
    expect(screen.queryByText(/more$/)).not.toBeInTheDocument();
  });

  it("summarizes the tasks past the limit", () => {
    seedTasks(10);
    render(<ThreadBackgroundTasksPreview threadId="thread-1" />);
    expect(screen.getAllByRole("listitem")).toHaveLength(8);
    expect(screen.getByText("Running background tasks: 10")).toBeInTheDocument();
    expect(screen.getByText("+2 more")).toBeInTheDocument();
  });
});
