// @vitest-environment jsdom
import { fireEvent, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { PrStackInfo } from "@/shared/contracts";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";
import { PrStackSection } from "./PrStackSection";

function makeStack(overrides: Partial<PrStackInfo> = {}): PrStackInfo {
  return {
    kind: "derived",
    base: "main",
    layers: [
      {
        number: 1,
        title: "Layer one",
        state: "open",
        isDraft: false,
        headBranch: "feat/1",
        baseBranch: "main",
        headSha: "1".repeat(40),
      },
      {
        number: 2,
        title: "Layer two",
        state: "open",
        isDraft: false,
        headBranch: "feat/2",
        baseBranch: "feat/1",
        headSha: "2".repeat(40),
      },
    ],
    ...overrides,
  };
}

describe("PrStackSection", () => {
  it("renders stack layers, navigates on click, links on GitHub, and confirms multi-layer restack", async () => {
    const onSelectPr = vi.fn<(n: number) => void>();
    const onLinkStack = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
    const onRestack = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
    const onMergeStack = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);

    render(
      <PrStackSection
        currentPrNumber={2}
        stack={makeStack()}
        preferredMethod="squash"
        supportsStacks
        supportsStackActions
        onSelectPr={onSelectPr}
        onLinkStack={onLinkStack}
        onRestack={onRestack}
        onMergeStack={onMergeStack}
      />,
    );

    const layerTwo = screen.getByRole("button", { name: /Layer two/ });
    expect(layerTwo).toHaveAttribute("aria-current", "step");
    expect(layerTwo.className).toContain("rounded-3xl");

    fireEvent.click(screen.getByRole("button", { name: /Layer one/ }));
    expect(onSelectPr).toHaveBeenCalledWith(1);

    fireEvent.click(screen.getByRole("button", { name: "Link on GitHub" }));
    expect(onLinkStack).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Restack" }));
    expect(onRestack).not.toHaveBeenCalled();
    expect(await screen.findByText("Restack 2 pull requests?")).toBeInTheDocument();
    const confirmButtons = screen.getAllByRole("button", { name: "Restack" });
    fireEvent.click(confirmButtons[confirmButtons.length - 1]!);
    expect(onRestack).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Merge stack" }));
    expect(onMergeStack).not.toHaveBeenCalled();
    expect(await screen.findByText("Merge 2 pull requests?")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Confirm merge" }));
    expect(onMergeStack).toHaveBeenCalledWith(
      [
        { number: 1, headBranch: "feat/1", headSha: "1".repeat(40) },
        { number: 2, headBranch: "feat/2", headSha: "2".repeat(40) },
      ],
      "squash",
      undefined,
    );
  });

  it("disables Merge stack when lower layers include a draft, closed PR, or missing SHA", () => {
    const cases: { name: string; stack: PrStackInfo; message: string }[] = [
      {
        name: "draft",
        stack: makeStack({
          layers: [
            { ...makeStack().layers[0]!, state: "draft", isDraft: true },
            makeStack().layers[1]!,
          ],
        }),
        message: "Lower layers include a draft PR.",
      },
      {
        name: "closed",
        stack: makeStack({
          layers: [{ ...makeStack().layers[0]!, state: "closed" }, makeStack().layers[1]!],
        }),
        message: "Lower layers include a closed PR.",
      },
      {
        name: "missing-sha",
        stack: makeStack({
          layers: [{ ...makeStack().layers[0]!, headSha: undefined }, makeStack().layers[1]!],
        }),
        message: "Refresh to load head commits before merging the stack.",
      },
    ];

    for (const item of cases) {
      const { unmount } = render(
        <PrStackSection
          currentPrNumber={2}
          stack={item.stack}
          preferredMethod="squash"
          supportsStackActions
          onSelectPr={vi.fn<() => void>()}
          onMergeStack={vi.fn<() => Promise<void>>()}
        />,
      );
      expect(screen.getByRole("button", { name: "Merge stack" })).toBeDisabled();
      expect(screen.getByText(item.message)).toBeInTheDocument();
      unmount();
    }
  });
});
