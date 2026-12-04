import { describe, expect, it } from "vitest";
import { buildOpenCodeSessionPermissions, sanitizeOpenCodeMcpId } from "./permissions";

describe("OpenCode session permissions", () => {
  describe("buildOpenCodeSessionPermissions", () => {
    it.each(["yolo", "never"])(
      "allows full access for %s while keeping question forms interactive",
      (policy) => {
        expect(buildOpenCodeSessionPermissions(policy)).toEqual([
          { action: "*", resource: "*", effect: "allow" },
          { action: "question", resource: "*", effect: "allow" },
        ]);
      },
    );
  });

  it.each(["default", undefined])("asks for tools under %s", (policy) => {
    expect(buildOpenCodeSessionPermissions(policy)[0]?.effect).toBe("ask");
  });

  it("appends sanitized deny rules after yolo catch-all rules for per-thread MCP isolation", () => {
    expect(
      buildOpenCodeSessionPermissions("yolo", {
        deniedMcpServers: ["github.com", "browser", "github.com"],
        disabledMcpTools: [
          { server: "poracode.cross", tool: "spawn/agent" },
          { server: "poracode.cross", tool: "delete" },
        ],
      }),
    ).toEqual([
      { action: "*", resource: "*", effect: "allow" },
      { action: "question", resource: "*", effect: "allow" },
      { action: "browser_*", resource: "*", effect: "deny" },
      { action: "github_com_*", resource: "*", effect: "deny" },
      { action: "poracode_cross_delete", resource: "*", effect: "deny" },
      { action: "poracode_cross_spawn_agent", resource: "*", effect: "deny" },
    ]);
    expect(sanitizeOpenCodeMcpId("foo:bar/baz")).toBe("foo_bar_baz");
  });
});
