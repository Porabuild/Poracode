import { describe, expect, it, vi } from "vitest";
import { makeScrollByAbsolute } from "./absoluteScrollBy";

function scrollerAt(scrollLeft: number, scrollTop: number) {
  const element = document.createElement("div");
  element.scrollLeft = scrollLeft;
  element.scrollTop = scrollTop;
  const scrollTo = vi.fn<(options: ScrollToOptions) => void>();
  element.scrollTo = scrollTo as unknown as typeof element.scrollTo;
  makeScrollByAbsolute(element);
  return { element, scrollTo };
}

describe("makeScrollByAbsolute", () => {
  it("writes the target offset and leaves an unchanged axis alone", () => {
    const { element, scrollTo } = scrollerAt(0, 300);
    element.scrollBy({ behavior: "auto", left: 0, top: 45 });
    expect(scrollTo).toHaveBeenCalledExactlyOnceWith({ behavior: "auto", top: 345 });
  });

  it("accepts the two-number form", () => {
    const { element, scrollTo } = scrollerAt(20, 300);
    element.scrollBy(5, -50);
    expect(scrollTo).toHaveBeenCalledExactlyOnceWith({ left: 25, top: 250 });
  });
});
