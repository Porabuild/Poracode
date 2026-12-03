import { describe, expect, it } from "vitest";
import { isCloudOllamaModelTag } from "./ollamaModelInventory";

describe("isCloudOllamaModelTag", () => {
  it.each(["inkling-2-mini:cloud", "inkling-2-mini-cloud", "cloud"])(
    "flags the cloud-only tag %s",
    (id) => {
      expect(isCloudOllamaModelTag(id)).toBe(true);
    },
  );

  it("does not flag a tag that merely contains 'cloud'", () => {
    expect(isCloudOllamaModelTag("cloudy-2-mini:latest")).toBe(false);
  });
});
