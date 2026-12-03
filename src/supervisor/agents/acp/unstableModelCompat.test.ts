import { describe, expect, it } from "vitest";
import {
  readUnstableInitializeModels,
  readUnstableSessionModels,
  setUnstableSessionModel,
} from "./unstableModelCompat";

describe("readUnstableSessionModels", () => {
  it("reads the pre-1.0 models field from a session response", () => {
    const result = readUnstableSessionModels({
      sessionId: "s-1",
      models: {
        currentModelId: "grok-4.5[effort=high,fast=true]",
        availableModels: [
          { modelId: "default[]", name: "Auto" },
          { modelId: "grok-4.5[effort=high,fast=true]", name: "grok-4.5", description: "fast" },
        ],
      },
    });

    expect(result).toEqual({
      currentModelId: "grok-4.5[effort=high,fast=true]",
      availableModels: [
        { modelId: "default[]", name: "Auto" },
        { modelId: "grok-4.5[effort=high,fast=true]", name: "grok-4.5", description: "fast" },
      ],
    });
  });

  it("omits currentModelId when the agent does not report one", () => {
    const result = readUnstableSessionModels({
      models: { availableModels: [{ modelId: "m-1", name: "One" }] },
    });

    expect(result).toEqual({ availableModels: [{ modelId: "m-1", name: "One" }] });
    expect(result && "currentModelId" in result).toBe(false);
  });

  it("drops malformed model entries instead of failing", () => {
    const result = readUnstableSessionModels({
      models: {
        availableModels: [{ modelId: "m-1", name: "One" }, { modelId: 42 }, null, "junk"],
      },
    });

    expect(result?.availableModels).toEqual([{ modelId: "m-1", name: "One" }]);
  });

  describe("returns undefined for responses without the unstable field", () => {
    it('{ sessionId: "s-1" }', () => {
      expect(readUnstableSessionModels({ sessionId: "s-1" })).toBeUndefined();
    });

    it("{ models: {} }", () => {
      expect(readUnstableSessionModels({ models: {} })).toBeUndefined();
    });

    it('{ models: { availableModels: "nope" } }', () => {
      expect(readUnstableSessionModels({ models: { availableModels: "nope" } })).toBeUndefined();
    });

    it("undefined", () => {
      expect(readUnstableSessionModels(undefined)).toBeUndefined();
    });

    it("null", () => {
      expect(readUnstableSessionModels(null)).toBeUndefined();
    });
  });
});

describe("readUnstableInitializeModels", () => {
  it("reads Grok's initialize._meta.modelState shape", () => {
    expect(
      readUnstableInitializeModels({
        modelState: {
          currentModelId: "grok-4.5",
          availableModels: [
            {
              modelId: "grok-4.5",
              name: "Grok 4.5",
              _meta: { totalContextTokens: 500_000 },
            },
          ],
        },
      }),
    ).toEqual({
      currentModelId: "grok-4.5",
      availableModels: [
        {
          modelId: "grok-4.5",
          name: "Grok 4.5",
          _meta: { totalContextTokens: 500_000 },
        },
      ],
    });
  });
});

describe("setUnstableSessionModel", () => {
  it("sends the removed session/set_model request through the raw escape hatch", async () => {
    const calls: Array<{ method: string; params: unknown }> = [];
    const connection: Parameters<typeof setUnstableSessionModel>[0] = {
      request: async (method, params) => {
        calls.push({ method, params });
      },
    };

    await setUnstableSessionModel(connection, { sessionId: "s-1", modelId: "m-2" });

    expect(calls).toEqual([
      {
        method: "session/set_model",
        params: { sessionId: "s-1", modelId: "m-2" },
      },
    ]);
  });
});
