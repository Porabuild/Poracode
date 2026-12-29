import { Virtualizer } from "@tanstack/react-virtual";

export function reference(heights, height, overscan, end = false) {
  const element = { scrollHeight: heights.reduce((a, b) => a + b, 0), clientHeight: height };
  const instance = new Virtualizer({
    anchorTo: end ? "end" : "start",
    scrollEndThreshold: 0,
    count: heights.length,
    estimateSize: (i) => heights[i],
    overscan,
    getScrollElement: () => element,
    initialRect: { width: 640, height },
    scrollToFn() {},
    observeElementRect() {},
    observeElementOffset() {},
  });
  instance.scrollElement = element;
  instance.getTotalSize();
  return instance;
}
