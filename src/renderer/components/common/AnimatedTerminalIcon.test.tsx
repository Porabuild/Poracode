import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { AnimatedTerminalIcon } from "./AnimatedTerminalIcon";

describe("AnimatedTerminalIcon", () => {
  it("renders a single static SVG with no inline style when idle", () => {
    const { container } = render(<AnimatedTerminalIcon className="size-3.5" />);

    const svgs = container.querySelectorAll("svg");
    expect(svgs).toHaveLength(1);
    expect(svgs[0]).toHaveClass("size-3.5");
    expect(container.querySelector("style")).toBeNull();
    expect(container.querySelector(".poracode-terminal-cursor-breath")).toBeNull();
    expect(container.querySelector('path[d="M11 13h4"]')).not.toBeNull();
    expect(container.querySelector('path[d="m7 11 2-2-2-2"]')).not.toBeNull();
    expect(container.querySelector("rect")).not.toBeNull();
  });

  it("splits the breathing cursor onto an overlaid root SVG layer without inline style when busy", () => {
    const { container } = render(<AnimatedTerminalIcon isBusy className="size-3.5" />);

    expect(container.querySelector("style")).toBeNull();
    const wrapper = container.firstElementChild;
    expect(wrapper?.tagName).toBe("SPAN");
    expect(wrapper).toHaveClass("size-3.5");

    const svgs = container.querySelectorAll("svg");
    expect(svgs).toHaveLength(2);
    expect(svgs[0]?.querySelector('path[d="M11 13h4"]')).toBeNull();
    expect(svgs[0]?.querySelector('path[d="m7 11 2-2-2-2"]')).not.toBeNull();
    expect(svgs[0]?.querySelector("rect")).not.toBeNull();

    expect(svgs[1]).toHaveClass("poracode-terminal-cursor-breath");
    expect(svgs[1]).toHaveAttribute("aria-hidden", "true");
    expect(svgs[1]?.querySelector('path[d="M11 13h4"]')).not.toBeNull();
  });

  it("forwards stroke presentation props consistently to the overlaid cursor layer", () => {
    const { container } = render(
      <AnimatedTerminalIcon isBusy strokeWidth={1.5} stroke="#ff0000" className="size-4" />,
    );

    const svgs = container.querySelectorAll("svg");
    expect(svgs).toHaveLength(2);
    for (const svg of svgs) {
      expect(svg).toHaveAttribute("stroke-width", "1.5");
      expect(svg).toHaveAttribute("stroke", "#ff0000");
    }
  });
});
