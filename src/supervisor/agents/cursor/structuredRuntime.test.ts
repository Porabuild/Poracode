import { describe, expect, it } from "vitest";
import { cursorSdkSessionId } from "./structuredRuntime";

describe("runtime-prefixed Cursor session ids", () => {
  it("prefixes each SDK id exactly once", () => {
    expect(cursorSdkSessionId("agent-1")).toBe("sdk:agent-1");
    expect(cursorSdkSessionId("sdk:agent-1")).toBe("sdk:agent-1");
  });
});
