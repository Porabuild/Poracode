import { describe, expect, it } from "vitest";
import {
  computeStackMergeScope,
  findStackForPr,
  isolatePrStack,
  resolvePrStacks,
  stackNeedsRestack,
  stackRestackPins,
} from "./prStacks";

describe("prStacks", () => {
  it("groups derived branch-chain stacks bottom-to-top", () => {
    const stacks = resolvePrStacks([
      {
        repository: "acme/app",
        number: 12,
        headBranch: "feat/c",
        baseBranch: "feat/b",
        headSha: "c".repeat(40),
        state: "open",
      },
      {
        repository: "acme/app",
        number: 10,
        headBranch: "feat/a",
        baseBranch: "main",
        headSha: "a".repeat(40),
        state: "open",
      },
      {
        repository: "acme/app",
        number: 11,
        headBranch: "feat/b",
        baseBranch: "feat/a",
        headSha: "b".repeat(40),
        state: "open",
      },
    ]);

    expect(stacks).toHaveLength(1);
    expect(stacks[0]?.kind).toBe("derived");
    expect(stacks[0]?.base).toBe("main");
    expect(stacks[0]?.layers.map((layer) => layer.number)).toEqual([10, 11, 12]);
  });

  it("handles cycles without infinite loops", () => {
    const stacks = resolvePrStacks([
      {
        repository: "acme/app",
        number: 1,
        headBranch: "a",
        baseBranch: "b",
        state: "open",
      },
      {
        repository: "acme/app",
        number: 2,
        headBranch: "b",
        baseBranch: "a",
        state: "open",
      },
    ]);

    expect(stacks).toEqual([]);
  });

  it("prefers native stacks and detects merged parent needing retarget", () => {
    const lookup = findStackForPr(
      20,
      "acme/app",
      [
        {
          repository: "acme/app",
          number: 19,
          headBranch: "feat/base",
          baseBranch: "main",
          state: "merged",
        },
        {
          repository: "acme/app",
          number: 20,
          headBranch: "feat/child",
          baseBranch: "feat/base",
          state: "open",
        },
      ],
      {
        kind: "native",
        number: 3,
        base: "main",
        layers: [
          {
            number: 19,
            headBranch: "feat/base",
            baseBranch: "main",
            state: "merged",
          },
          {
            number: 20,
            headBranch: "feat/child",
            baseBranch: "feat/base",
            state: "open",
            headSha: "2".repeat(40),
          },
        ],
      },
    );

    expect(lookup?.stack.kind).toBe("native");
    expect(lookup?.position).toBe(2);
    expect(lookup?.parent?.number).toBe(19);
    expect(lookup?.baseMergedNeedsRetarget).toBe(true);
  });

  it("computes stack merge scope and blockers", () => {
    const draftBlocked = computeStackMergeScope(
      {
        kind: "derived",
        base: "main",
        layers: [
          {
            number: 1,
            headBranch: "a",
            headSha: "a".repeat(40),
            state: "draft",
            isDraft: true,
          },
          {
            number: 2,
            headBranch: "b",
            headSha: "b".repeat(40),
            state: "open",
          },
        ],
      },
      2,
    );
    expect(draftBlocked.blocker).toBe("draft-layers");

    const ready = computeStackMergeScope(
      {
        kind: "derived",
        base: "main",
        layers: [
          { number: 1, headBranch: "a", headSha: "a".repeat(40), state: "merged" },
          { number: 2, headBranch: "b", headSha: "b".repeat(40), state: "open" },
          { number: 3, headBranch: "c", headSha: "c".repeat(40), state: "open" },
        ],
      },
      3,
    );
    expect(ready.blocker).toBeNull();
    expect(ready.layers.map((layer) => layer.number)).toEqual([2, 3]);
    expect(ready.expectedLayers).toHaveLength(2);
  });

  it("excludes sibling branches when computing merge scope on a branching stack", () => {
    const scope = computeStackMergeScope(
      {
        kind: "derived",
        base: "main",
        layers: [
          {
            number: 1,
            headBranch: "feat/base",
            baseBranch: "main",
            headSha: "1".repeat(40),
            state: "open",
          },
          {
            number: 2,
            headBranch: "feat/sibling-a",
            baseBranch: "feat/base",
            headSha: "2".repeat(40),
            state: "draft",
            isDraft: true,
          },
          {
            number: 3,
            headBranch: "feat/sibling-b",
            baseBranch: "feat/base",
            headSha: "3".repeat(40),
            state: "open",
          },
        ],
      },
      3,
    );

    expect(scope.blocker).toBeNull();
    expect(scope.layers.map((layer) => layer.number)).toEqual([1, 3]);
  });

  describe("restack", () => {
    const layer = (
      number: number,
      baseBranch: string,
      state: "open" | "merged" | "draft" = "open",
    ) => ({ number, headBranch: `b${number}`, baseBranch, headSha: `sha${number}`, state });
    const stack = (...layers: ReturnType<typeof layer>[]) => ({
      kind: "derived",
      base: "main",
      layers,
    });

    it("is needed only while an open layer targets a merged layer's branch", () => {
      expect(stackNeedsRestack(stack(layer(1, "main"), layer(2, "b1")))).toBe(false);
      expect(stackNeedsRestack(stack(layer(1, "main", "merged"), layer(2, "b1")))).toBe(true);
      expect(stackNeedsRestack(stack(layer(1, "main", "merged"), layer(2, "main")))).toBe(false);
    });

    it("pins every open layer or none", () => {
      const layers = [layer(1, "main", "merged"), layer(2, "b1"), layer(3, "b2", "draft")];
      expect(stackRestackPins(stack(...layers)).map((pin) => pin.number)).toEqual([2, 3]);
      const { headSha: _headSha, ...unpinned } = layer(3, "b2");
      expect(
        stackRestackPins({ kind: "derived", base: "main", layers: [layer(2, "main"), unpinned] }),
      ).toEqual([]);
    });
  });

  describe("isolatePrStack", () => {
    const layer = (
      number: number,
      headBranch: string,
      baseBranch: string,
      state: "open" | "merged" = "open",
    ) => ({ number, headBranch, baseBranch, state });
    const numbers = (kind: string, layers: ReturnType<typeof layer>[], prNumber: number) =>
      isolatePrStack({ kind, base: "main", layers }, prNumber)?.layers.map((item) => item.number);

    it("keeps a real chain whole", () => {
      const layers = [layer(1, "a", "main"), layer(2, "b", "a"), layer(3, "c", "b")];
      expect(numbers("derived", layers, 2)).toEqual([1, 2, 3]);
    });

    it("does not stack a feature on the release that merges its base branch", () => {
      for (const state of ["open", "merged"] as const) {
        const layers = [layer(1, "develop", "main", state), layer(2, "feature", "develop")];
        expect(numbers("derived", layers, 2)).toBeUndefined();
      }
    });

    it("does not stack features on a back-merge from the default branch", () => {
      const layers = [layer(1, "main", "develop"), layer(2, "feature", "main")];
      expect(numbers("derived", layers, 2)).toBeUndefined();
    });

    it("keeps only the chain that sits above a shared branch", () => {
      const layers = [
        layer(1, "develop", "main"),
        layer(2, "a", "develop"),
        layer(3, "other", "develop"),
        layer(4, "b", "a"),
      ];
      expect(numbers("derived", layers, 4)).toEqual([2, 4]);
      expect(isolatePrStack({ kind: "derived", base: "main", layers }, 4)?.base).toBe("develop");
      expect(numbers("derived", layers, 3)).toBeUndefined();
    });

    it("trusts a stack the host reported itself", () => {
      const layers = [layer(1, "develop", "main"), layer(2, "feature", "develop")];
      expect(numbers("native", layers, 2)).toEqual([1, 2]);
    });
  });
});
