/** Turn relative scroll writes on this element into absolute ones.
 *
 * LegendList keeps the reader's row in place with `scrollBy` when rows above it
 * are added or measured. During a momentum scroll iOS WebKit can apply such an
 * offset again to its own position, which moves the transcript. An absolute
 * target lands in the same place however often it is applied. */
export function makeScrollByAbsolute(element: HTMLElement): void {
  element.scrollBy = (optionsOrLeft?: ScrollToOptions | number, topDelta?: number) => {
    const { left, top, ...options } =
      typeof optionsOrLeft === "number"
        ? { left: optionsOrLeft, top: topDelta }
        : (optionsOrLeft ?? {});
    element.scrollTo({
      ...options,
      ...(left ? { left: element.scrollLeft + left } : {}),
      ...(top ? { top: element.scrollTop + top } : {}),
    });
  };
}
