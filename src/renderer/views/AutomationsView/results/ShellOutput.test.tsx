// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ShellOutput } from "./ShellOutput";

afterEach(() => vi.restoreAllMocks());

it("opens at the end of the output", () => {
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(900);
  const { rerender } = render(<ShellOutput text="first run" />);
  const output = screen.getByText("first run");
  expect(output.scrollTop).toBe(900);
  output.scrollTop = 0;
  rerender(<ShellOutput text="second run" />);
  expect(output.scrollTop).toBe(900);
});
