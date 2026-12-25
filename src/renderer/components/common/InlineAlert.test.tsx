import { cleanup, render, screen } from "@testing-library/react";
import { AlertTriangle } from "lucide-react";
import { afterEach, describe, expect, it } from "vitest";
import { InlineAlert } from "./InlineAlert";

describe("InlineAlert", () => {
  afterEach(cleanup);

  it("defaults danger to role=alert and non-danger tones to role=status", () => {
    const { rerender } = render(<InlineAlert tone="danger">Failed to load.</InlineAlert>);
    expect(screen.getByRole("alert")).toHaveClass("inline-alert", "inline-alert--danger");

    for (const tone of ["warning", "success", "info"] as const) {
      rerender(<InlineAlert tone={tone}>Notice</InlineAlert>);
      expect(screen.getByRole("status")).toHaveClass("inline-alert", `inline-alert--${tone}`);
    }
  });

  it("supports explicit role overrides including role=none", () => {
    const { container } = render(
      <InlineAlert tone="danger" role="none" data-testid="plain-alert">
        Silent
      </InlineAlert>,
    );
    const el = screen.getByTestId("plain-alert");
    expect(el.getAttribute("role")).toBeNull();
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it("renders optional icon, title, body, action, and compact density", () => {
    render(
      <InlineAlert
        tone="warning"
        density="compact"
        icon={<AlertTriangle data-testid="alert-icon" className="size-3.5" />}
        title="Protected data"
        action={<button type="button">Retry</button>}
        className="mt-2"
      >
        <p>Some items will be skipped.</p>
      </InlineAlert>,
    );

    const banner = screen.getByRole("status");
    expect(banner).toHaveClass(
      "inline-alert",
      "inline-alert--warning",
      "inline-alert--compact",
      "flex",
      "mt-2",
    );
    expect(screen.getByTestId("alert-icon")).toBeInTheDocument();
    expect(screen.getByText("Protected data")).toHaveClass("font-medium");
    expect(screen.getByText("Some items will be skipped.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
  });

  it("renders iconless content directly without an extra flex wrapper", () => {
    render(
      <InlineAlert tone="danger" data-testid="simple-alert">
        Simple error
      </InlineAlert>,
    );
    const el = screen.getByTestId("simple-alert");
    expect(el.textContent).toBe("Simple error");
    expect(el.children).toHaveLength(0);
  });
});
