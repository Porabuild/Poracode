import { describe, expect, it } from "vitest";
import stamped from "./fixtures/selection-binding-v1/config-terminal-stamped.json";
import future from "./fixtures/selection-binding-v1/config-future-version.json";
import malformed from "./fixtures/selection-binding-v1/binding-malformed-cases.json";
import { modelSelectionSchema } from "./selectionBinding.schemas";
import {
  hasUnsupportedSelectionBinding,
  projectPersistedSelectionBinding,
} from "./persistedSelectionBinding";

// The single wire-schema issue each malformed fixture must produce, pinned as
// a field projection (code, path, and unrecognized keys when present) rather
// than Zod message text. Every entry is rooted at `selectionBinding`.
const EXPECTED_WIRE_ISSUES = {
  "empty-inert-map": { code: "invalid_union", path: ["selectionBinding", "inertValues"] },
  "null-binding": { code: "invalid_type", path: ["selectionBinding"] },
  "missing-binding-field": { code: "invalid_union", path: ["selectionBinding", "inertValues"] },
  "unknown-top-level-key": {
    code: "unrecognized_keys",
    path: ["selectionBinding"],
    keys: ["expectedValues"],
  },
  "unknown-inert-key": {
    code: "unrecognized_keys",
    path: ["selectionBinding", "inertValues"],
    keys: ["temperature"],
  },
  "null-axis-value": { code: "invalid_union", path: ["selectionBinding", "inertValues"] },
  "future-version": { code: "invalid_value", path: ["selectionBinding", "version"] },
  "wrong-kind": { code: "invalid_value", path: ["selectionBinding", "kind"] },
  "empty-model": { code: "too_small", path: ["selectionBinding", "model"] },
  "empty-agent-kind": { code: "too_small", path: ["selectionBinding", "owner", "agentKind"] },
  "empty-instance-id": {
    code: "too_small",
    path: ["selectionBinding", "owner", "agentInstanceId"],
  },
  "unknown-owner-key": {
    code: "unrecognized_keys",
    path: ["selectionBinding", "owner"],
    keys: ["distro"],
  },
  "missing-presentation-mode": {
    code: "invalid_value",
    path: ["selectionBinding", "owner", "presentationMode"],
  },
  "unknown-presentation-mode": {
    code: "invalid_value",
    path: ["selectionBinding", "owner", "presentationMode"],
  },
  "wrong-axis-type": { code: "invalid_union", path: ["selectionBinding", "inertValues"] },
  "unknown-axis": { code: "invalid_union", path: ["selectionBinding", "inertValues"] },
} as const;

if (
  JSON.stringify(Object.keys(EXPECTED_WIRE_ISSUES).sort()) !==
  JSON.stringify(malformed.cases.map((entry) => entry.reason).sort())
) {
  throw new Error(
    "EXPECTED_WIRE_ISSUES keys must exactly match binding-malformed-cases.json case reasons",
  );
}

describe("persisted selection metadata projection", () => {
  it("keeps legacy and recognized records without manufacturing metadata", () => {
    for (const value of [{ model: "m" }, stamped.config]) {
      expect(hasUnsupportedSelectionBinding(value)).toBe(false);
      expect(projectPersistedSelectionBinding(value)).toBe(value);
    }
  });

  describe.each(malformed.cases)("malformed selectionBinding $reason", ({ binding, reason }) => {
    const rawFor = () => ({
      model: "m",
      effort: "",
      fast: false,
      thinking: false,
      contextSize: "default",
      selectionBinding: binding,
    });

    it("reports the binding as unsupported metadata", () => {
      expect(hasUnsupportedSelectionBinding(rawFor())).toBe(true);
    });

    it("projects the five actual controls and preserves the original record", () => {
      const raw = rawFor();
      const before = JSON.stringify(raw);
      expect(projectPersistedSelectionBinding(raw)).toStrictEqual({
        model: "m",
        effort: "",
        fast: false,
        thinking: false,
        contextSize: "default",
      });
      expect(JSON.stringify(raw)).toBe(before);
      expect(hasUnsupportedSelectionBinding(raw)).toBe(true);
    });

    it("fails the wire schema with the pinned selectionBinding issue", () => {
      const parsed = modelSelectionSchema.safeParse(rawFor());
      expect(parsed.success).toBe(false);
      if (parsed.success) return;
      const issues = parsed.error.issues.map((issue) => ({
        code: issue.code,
        path: issue.path,
        ...("keys" in issue ? { keys: issue.keys } : {}),
      }));
      const expected = EXPECTED_WIRE_ISSUES[reason as keyof typeof EXPECTED_WIRE_ISSUES];
      expect(issues).toStrictEqual([expected]);
    });
  });

  it("keeps forward raw data while the read projection stays usable", () => {
    const raw = structuredClone(future.config);
    const before = JSON.stringify(raw);
    const { selectionBinding: _binding, ...actual } = raw;
    expect(projectPersistedSelectionBinding(raw)).toStrictEqual(actual);
    expect(JSON.stringify(raw)).toBe(before);
    expect(hasUnsupportedSelectionBinding(raw)).toBe(true);
  });

  describe("hasUnsupportedSelectionBinding", () => {
    // does not classify unrelated nested data as a selection container.
    it("pluginData selectionBinding version 200", () => {
      const raw = { model: "m", pluginData: { selectionBinding: { version: 200 } } };
      expect(hasUnsupportedSelectionBinding(raw)).toBe(false);
    });
  });

  describe("projectPersistedSelectionBinding", () => {
    // does not classify unrelated nested data as a selection container.
    it("pluginData selectionBinding version 200", () => {
      const raw = { model: "m", pluginData: { selectionBinding: { version: 200 } } };
      expect(projectPersistedSelectionBinding(raw)).toBe(raw);
    });
  });

  it("rejects own undefined metadata and never evaluates a metadata getter", () => {
    const absent = { model: "m", selectionBinding: undefined };
    expect(hasUnsupportedSelectionBinding(absent)).toBe(true);
    expect(projectPersistedSelectionBinding(absent)).toStrictEqual({ model: "m" });
    const getter = Object.defineProperty({ model: "m" }, "selectionBinding", {
      enumerable: true,
      get() {
        throw new Error("metadata getter must not run");
      },
    });
    expect(hasUnsupportedSelectionBinding(getter)).toBe(true);
    expect(projectPersistedSelectionBinding(getter)).toStrictEqual({ model: "m" });
  });
});
