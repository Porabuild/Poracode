import { describe, expect, it } from "vitest";
import {
  classifyFileChangeKind,
  inferFileChangeKindFromSource,
  normalizeDiffSummaryForKind,
} from "./fileChangeKind";

describe("inferFileChangeKindFromSource", () => {
  describe("reads apply_patch markers from patch text", () => {
    it("multiline string (21 chars)", () => {
      expect(inferFileChangeKindFromSource("*** Add File: a.ts\n+x")).toBe("create");
    });

    it("string (21 chars)", () => {
      expect(inferFileChangeKindFromSource("*** Delete File: a.ts")).toBe("delete");
    });

    it("multiline string (24 chars)", () => {
      expect(inferFileChangeKindFromSource("*** Update File: a.ts\n@@")).toBe("edit");
    });
  });

  describe("reads git-diff markers and unified hunks", () => {
    it("multiline string (31 chars)", () => {
      expect(inferFileChangeKindFromSource("new file mode 100644\n+++ b/a.ts")).toBe("create");
    });

    it("string (24 chars)", () => {
      expect(inferFileChangeKindFromSource("deleted file mode 100644")).toBe("delete");
    });

    it("multiline string (18 chars)", () => {
      expect(inferFileChangeKindFromSource("@@ -1,2 +1,3 @@\n+x")).toBe("edit");
    });
  });

  describe("honors direct changeKind/change_kind/type fields", () => {
    it("changeKind add becomes create", () => {
      expect(inferFileChangeKindFromSource({ changeKind: "add" })).toBe("create");
    });

    it("change_kind remove becomes delete", () => {
      expect(inferFileChangeKindFromSource({ change_kind: "remove" })).toBe("delete");
    });

    it("type update becomes edit", () => {
      expect(inferFileChangeKindFromSource({ type: "update" })).toBe("edit");
    });

    it("type modify becomes edit", () => {
      expect(inferFileChangeKindFromSource({ type: "modify" })).toBe("edit");
    });

    it("type move becomes edit", () => {
      expect(inferFileChangeKindFromSource({ type: "move" })).toBe("edit");
    });
  });

  describe("classifies uniform structured changes by their common type", () => {
    it("add and create kinds together become create", () => {
      expect(
        inferFileChangeKindFromSource({
          changes: [{ kind: { type: "add" } }, { kind: { type: "create" } }],
        }),
      ).toBe("create");
    });

    it("delete and remove kinds together become delete", () => {
      expect(
        inferFileChangeKindFromSource({
          changes: [{ kind: { type: "delete" } }, { kind: { type: "remove" } }],
        }),
      ).toBe("delete");
    });
  });

  it("classifies MIXED structured changes as edit (codex semantic, now unified — previously acp/opencode fell through to weaker heuristics)", () => {
    expect(
      inferFileChangeKindFromSource({
        changes: [{ kind: { type: "add" } }, { kind: { type: "delete" } }],
      }),
    ).toBe("edit");
  });

  describe("derives create/delete from oldText/newText emptiness", () => {
    it("empty oldText with newText becomes create", () => {
      expect(inferFileChangeKindFromSource({ oldText: "", newText: "content" })).toBe("create");
    });

    it("empty newText with oldText becomes delete", () => {
      expect(inferFileChangeKindFromSource({ oldText: "content", newText: "" })).toBe("delete");
    });
  });

  describe("follows nested args/input records (opencode payload shape)", () => {
    it("object with args", () => {
      expect(inferFileChangeKindFromSource({ args: { changeKind: "add" } })).toBe("create");
    });

    it("object with input", () => {
      expect(inferFileChangeKindFromSource({ input: { patch: "*** Delete File: a.ts" } })).toBe(
        "delete",
      );
    });
  });

  describe("returns undefined when nothing is conclusive", () => {
    it("object with path", () => {
      expect(inferFileChangeKindFromSource({ path: "a.ts" })).toBeUndefined();
    });

    it("string (10 chars)", () => {
      expect(inferFileChangeKindFromSource("plain text")).toBeUndefined();
    });

    it("undefined", () => {
      expect(inferFileChangeKindFromSource(undefined)).toBeUndefined();
    });
  });
});

describe("classifyFileChangeKind", () => {
  it("prefers concrete source evidence over the kind/title heuristics", () => {
    // Mixed structured changes now beat an explicit delete kind — the
    // divergence deliberately unified on the codex mixed→edit rule.
    expect(
      classifyFileChangeKind("delete", "Delete files", {
        changes: [{ kind: { type: "add" } }, { kind: { type: "delete" } }],
      }),
    ).toBe("edit");
  });

  describe("falls back to kind/title heuristics when sources are inconclusive", () => {
    it('"delete", undefined, empty object', () => {
      expect(classifyFileChangeKind("delete", undefined, {})).toBe("delete");
    });

    it("undefined, string (16 chars), empty object", () => {
      expect(classifyFileChangeKind(undefined, "Create component", {})).toBe("create");
    });

    it("undefined, string (9 chars), empty object", () => {
      expect(classifyFileChangeKind(undefined, "Edit file", {})).toBe("edit");
    });
  });

  it("treats a write with inline file content as a create", () => {
    expect(
      classifyFileChangeKind("write", undefined, { path: "a.ts", content: "export {};" }),
    ).toBe("create");
  });
});

describe("normalizeDiffSummaryForKind", () => {
  describe("zeroes the impossible side for create/delete and passes edits through", () => {
    it('"create", object with added, removed', () => {
      expect(normalizeDiffSummaryForKind("create", { added: 5, removed: 2 })).toEqual({
        added: 5,
        removed: 0,
      });
    });

    it('"delete", object with added, removed', () => {
      expect(normalizeDiffSummaryForKind("delete", { added: 5, removed: 2 })).toEqual({
        added: 0,
        removed: 2,
      });
    });

    it('"edit", object with added, removed', () => {
      expect(normalizeDiffSummaryForKind("edit", { added: 5, removed: 2 })).toEqual({
        added: 5,
        removed: 2,
      });
    });
  });
});
