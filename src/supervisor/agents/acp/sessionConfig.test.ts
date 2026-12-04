import type { ThreadConfig } from "@/shared/contracts";
import { describe, expect, it } from "vitest";
import { resolveModelConfigValue } from "./sessionConfig";

const previousConfig: ThreadConfig = {
  model: "model-a",
  effort: "low",
  mode: "agent",
  approvalPolicy: "default",
};

describe("resolveModelConfigValue", () => {
  it("resolves a Cursor-style fast model alias to the advertised wire value", () => {
    const configOptions = [
      {
        id: "model",
        category: "model",
        type: "select",
        currentValue: "kimi-k2.5[]",
        options: [
          { value: "default[]", name: "Auto" },
          { value: "composer-2[fast=true]", name: "composer-2" },
        ],
      },
      {
        id: "thought-level",
        category: "thought_level",
        type: "select",
        currentValue: "low",
        options: [
          { value: "low", name: "Low" },
          { value: "high", name: "High" },
        ],
      },
    ];

    expect(
      resolveModelConfigValue(
        { ...previousConfig, model: "composer-2", fast: true },
        configOptions,
      ),
    ).toEqual({
      configId: "model",
      value: "composer-2[fast=true]",
      currentValue: "kimi-k2.5[]",
    });
  });

  it("maps a public model id to its provider-tagged ACP value", () => {
    const configOptions = [
      {
        id: "model",
        category: "model",
        type: "select",
        currentValue: "coder-model(qwen-oauth)",
        options: [
          { value: "coder-model(qwen-oauth)", name: "coder-model" },
          {
            value: "qwen3.8-max-preview(openai)",
            name: "[ModelStudio Coding Plan] qwen3.8-max-preview",
          },
        ],
      },
    ];

    expect(
      resolveModelConfigValue({ ...previousConfig, model: "qwen3.8-max-preview" }, configOptions),
    ).toEqual({
      configId: "model",
      value: "qwen3.8-max-preview(openai)",
      currentValue: "coder-model(qwen-oauth)",
    });
  });

  it("maps a base model and effort pair to the exact ACP variant", () => {
    const configOptions = [
      {
        id: "model",
        category: "model",
        type: "select",
        currentValue: "gemini-3-flash-agent",
        options: [
          { value: "gemini-3-flash-agent", name: "Gemini 3.5 Flash (High)" },
          { value: "gemini-3.5-flash-low", name: "Gemini 3.5 Flash (Medium)" },
          { value: "gemini-3.5-flash-extra-low", name: "Gemini 3.5 Flash (Low)" },
        ],
      },
    ];

    expect(
      resolveModelConfigValue(
        { ...previousConfig, model: "gemini-3.5-flash", effort: "Medium" },
        configOptions,
      ),
    ).toEqual({
      configId: "model",
      value: "gemini-3.5-flash-low",
      currentValue: "gemini-3-flash-agent",
    });
  });

  it("prefers effort-qualified aliases over the base model alias", () => {
    const configOptions = [
      {
        id: "model",
        category: "model",
        type: "select",
        currentValue: "gpt-5.5[context=272k,reasoning=medium,fast=false]",
        options: [
          {
            value: "gpt-5.5[context=272k,reasoning=medium,fast=false]",
            name: "GPT-5.5",
          },
          {
            value: "gpt-5.5[context=272k,reasoning=high,fast=true]",
            name: "GPT-5.5 High Fast",
          },
        ],
      },
      {
        id: "thought-level",
        category: "thought_level",
        type: "select",
        currentValue: "low",
        options: [
          { value: "low", name: "Low" },
          { value: "high", name: "High" },
        ],
      },
    ];

    expect(
      resolveModelConfigValue(
        { ...previousConfig, model: "gpt-5.5", effort: "high", fast: true },
        configOptions,
      ),
    ).toEqual({
      configId: "model",
      value: "gpt-5.5[context=272k,reasoning=high,fast=true]",
      currentValue: "gpt-5.5[context=272k,reasoning=medium,fast=false]",
    });
  });

  it("returns undefined when the config has no model target", () => {
    const configOptions = [
      {
        id: "model",
        category: "model",
        type: "select",
        currentValue: "kimi-k2.5[]",
        options: [
          { value: "default[]", name: "Auto" },
          { value: "composer-2[fast=true]", name: "composer-2" },
        ],
      },
    ];

    expect(
      resolveModelConfigValue({ ...previousConfig, model: "" }, configOptions),
    ).toBeUndefined();
  });

  it("returns undefined when no model selector is advertised", () => {
    const configOptions = [
      {
        id: "thought-level",
        category: "thought_level",
        type: "select",
        currentValue: "low",
        options: [
          { value: "low", name: "Low" },
          { value: "high", name: "High" },
        ],
      },
    ];

    expect(
      resolveModelConfigValue(
        { ...previousConfig, model: "composer-2", fast: true },
        configOptions,
      ),
    ).toBeUndefined();
  });

  it("returns undefined when no advertised option matches the model alias", () => {
    const configOptions = [
      {
        id: "model",
        category: "model",
        type: "select",
        currentValue: "kimi-k2.5[]",
        options: [
          { value: "default[]", name: "Auto" },
          { value: "composer-2[fast=true]", name: "composer-2" },
        ],
      },
    ];

    expect(
      resolveModelConfigValue({ ...previousConfig, model: "unlisted-model" }, configOptions),
    ).toBeUndefined();
  });
});
