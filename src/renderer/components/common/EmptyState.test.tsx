import { cleanup, render, screen } from "@testing-library/react";
import { Box } from "lucide-react";
import { afterEach, describe, expect, it } from "vitest";
import { EmptyState } from "./EmptyState";

describe("EmptyState", () => {
  afterEach(cleanup);

  it("renders centered muted copy with default, compact, and spacious densities", () => {
    const { rerender } = render(<EmptyState data-testid="empty">No results</EmptyState>);
    expect(screen.getByTestId("empty")).toHaveClass("empty-state");

    rerender(
      <EmptyState data-testid="empty" density="compact">
        No results
      </EmptyState>,
    );
    expect(screen.getByTestId("empty")).toHaveClass("empty-state", "empty-state--compact");

    rerender(
      <EmptyState data-testid="empty" density="spacious">
        No results
      </EmptyState>,
    );
    expect(screen.getByTestId("empty")).toHaveClass("empty-state", "empty-state--spacious");
  });

  it("supports framed Soft hairline dashed borders, icon, title, description, and action", () => {
    render(
      <EmptyState
        data-testid="framed-empty"
        framed
        icon={<Box data-testid="empty-icon" className="size-6" />}
        title="No skills found"
        description="Add a skill to .agents/skills."
        action={<button type="button">Browse</button>}
      />,
    );

    const root = screen.getByTestId("framed-empty");
    expect(root).toHaveClass("empty-state", "empty-state--framed");
    expect(screen.getByTestId("empty-icon")).toBeInTheDocument();
    expect(screen.getByText("No skills found")).toHaveClass("font-medium", "text-foreground");
    expect(screen.getByText("Add a skill to .agents/skills.")).toHaveClass("text-xs", "text-muted");
    expect(screen.getByRole("button", { name: "Browse" })).toBeInTheDocument();
  });
});
