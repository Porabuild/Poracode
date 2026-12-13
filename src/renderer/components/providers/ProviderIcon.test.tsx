import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { ProviderIcon } from "./ProviderIcon";
import "./claude";
import "./grok";

describe("ProviderIcon", () => {
  it("uses the ACP instance id for generic fallback initials", () => {
    render(<ProviderIcon kind="acp-generic:example-agent" />);

    expect(screen.getByText("E")).toBeInTheDocument();
  });

  it("uses the Claude profile label for the profile badge initial", () => {
    render(<ProviderIcon kind="claude:home" fallbackLabel="Claude Home" />);

    expect(screen.getByText("H")).toBeInTheDocument();
    expect(screen.queryByText("C")).not.toBeInTheDocument();
  });

  it("uses the Claude profile id for the badge when no display label is provided", () => {
    render(<ProviderIcon kind="claude:personal" fallbackLabel="claude:personal" />);

    expect(screen.getByText("P")).toBeInTheDocument();
    expect(screen.queryByText("C")).not.toBeInTheDocument();
  });

  it("badges the canonical Grok Build profile with its own initial", () => {
    render(<ProviderIcon kind="grok:work" fallbackLabel="Grok Build Work" />);

    expect(screen.getByText("W")).toBeInTheDocument();
  });

  it("badges retired cursor and scoped grok profile usage cards with the profile initial", () => {
    const view = render(<ProviderIcon kind="cursor:work" fallbackLabel="Grok Build Work" />);
    expect(screen.getByText("W")).toBeInTheDocument();
    expect(screen.queryByText("G")).not.toBeInTheDocument();

    view.rerender(
      <ProviderIcon kind="grok:work@native" fallbackLabel="Grok Build work (Windows)" />,
    );
    expect(screen.getByText("W")).toBeInTheDocument();
    expect(screen.queryByText("G")).not.toBeInTheDocument();
  });

  it.each([
    ["grok:rabota", "Grok Build Работа"],
    ["cursor:rabota", "Cursor Работа"],
  ])("uses the first grapheme of a non-Latin profile label for %s", (kind, fallbackLabel) => {
    render(<ProviderIcon kind={kind} fallbackLabel={fallbackLabel} />);

    expect(screen.getByText("Р")).toBeInTheDocument();
    expect(screen.queryByText("?")).not.toBeInTheDocument();
  });

  it("mounts the shared shine band only while an external provider is working", () => {
    const view = render(
      <ProviderIcon kind="acp-generic:example" tone="working" icon="/icon.svg" />,
    );
    expect(view.container.querySelector(".poracode-provider-icon__mask-scan-band")).not.toBeNull();
    view.rerender(<ProviderIcon kind="acp-generic:example" tone="active" icon="/icon.svg" />);
    expect(view.container.querySelector(".poracode-provider-icon__mask-scan-band")).toBeNull();
  });
});
