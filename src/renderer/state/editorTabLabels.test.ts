import { describe, expect, it } from "vitest";
import { buildTabParentLabels } from "./editorTabLabels";

describe("buildTabParentLabels", () => {
  it("omits unique basenames", () => {
    const labels = buildTabParentLabels(["src/a.ts", "src/nested/b.ts", "README.md"]);
    expect(labels.size).toBe(0);
  });

  it("uses one trailing directory segment for single-level collisions", () => {
    const labels = buildTabParentLabels([
      "src/renderer/components/common/index.ts",
      "src/shared/contracts/index.ts",
      "src/renderer/App.tsx",
    ]);
    expect(labels.get("src/renderer/components/common/index.ts")).toBe("common/");
    expect(labels.get("src/shared/contracts/index.ts")).toBe("contracts/");
    expect(labels.has("src/renderer/App.tsx")).toBe(false);
  });

  it("expands to the shortest unique suffix for multi-level collisions", () => {
    const labels = buildTabParentLabels([
      "packages/web/src/index.ts",
      "packages/cli/src/index.ts",
      "packages/cli/lib/index.ts",
    ]);
    expect(labels.get("packages/web/src/index.ts")).toBe("web/src/");
    expect(labels.get("packages/cli/src/index.ts")).toBe("cli/src/");
    expect(labels.get("packages/cli/lib/index.ts")).toBe("cli/lib/");
  });

  it("handles root-level collisions with nested files cleanly", () => {
    const labels = buildTabParentLabels(["index.ts", "src/index.ts"]);
    expect(labels.has("index.ts")).toBe(false);
    expect(labels.get("src/index.ts")).toBe("src/");
  });

  it("normalizes Windows backslash separators", () => {
    const labels = buildTabParentLabels(["src\\alpha\\types.ts", "src\\beta\\types.ts"]);
    expect(labels.get("src\\alpha\\types.ts")).toBe("alpha/");
    expect(labels.get("src\\beta\\types.ts")).toBe("beta/");
  });
});
