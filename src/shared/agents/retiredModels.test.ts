import { describe, expect, it } from "vitest";
import { QWEN_DEFAULT_MODEL_ID, QWEN_RETIRED_PREVIEW_MODEL_ID } from "./qwenModels";
import { RETIRED_MODEL_REPLACEMENTS, retiredModelReplacement } from "./retiredModels";

describe("retiredModelReplacement", () => {
  it("maps a registered retired model to its replacement", () => {
    expect(retiredModelReplacement("qwen", QWEN_RETIRED_PREVIEW_MODEL_ID)).toBe(
      QWEN_DEFAULT_MODEL_ID,
    );
  });

  it("qwen, QWEN_DEFAULT_MODEL_ID", () => {
    expect(retiredModelReplacement("qwen", QWEN_DEFAULT_MODEL_ID)).toBeUndefined();
  });

  it("claude:qwen, QWEN_RETIRED_PREVIEW_MODEL_ID", () => {
    expect(retiredModelReplacement("claude:qwen", QWEN_RETIRED_PREVIEW_MODEL_ID)).toBeUndefined();
  });

  it("codex, QWEN_RETIRED_PREVIEW_MODEL_ID", () => {
    expect(retiredModelReplacement("codex", QWEN_RETIRED_PREVIEW_MODEL_ID)).toBeUndefined();
  });

  it("never resolves the inherited constructor agent kind", () => {
    expect(retiredModelReplacement("constructor", "toString")).toBeUndefined();
  });

  it("never resolves the inherited __proto__ model id", () => {
    expect(retiredModelReplacement("qwen", "__proto__")).toBeUndefined();
  });

  it("never resolves the inherited hasOwnProperty model id", () => {
    expect(retiredModelReplacement("qwen", "hasOwnProperty")).toBeUndefined();
  });

  it("only registers replacements that are not themselves retired", () => {
    for (const [agentKind, models] of Object.entries(RETIRED_MODEL_REPLACEMENTS)) {
      for (const replacement of Object.values(models)) {
        expect(retiredModelReplacement(agentKind, replacement)).toBeUndefined();
      }
    }
  });
});
