import { describe, expect, it } from "vitest";
import { parsePermissionReply } from "./requestResponses";

describe("parsePermissionReply", () => {
  it.each([
    [{ optionId: "once" }, "once"],
    [{ optionId: "always" }, "always"],
    [{ decision: "accept" }, "once"],
    [{ decision: "acceptForSession" }, "always"],
    [{ optionId: "reject" }, "reject"],
    [{ optionId: "reject-for-session" }, "reject"],
    [{}, "reject"],
    [null, "reject"],
    [{ action: "cancel" }, "reject"],
  ])("only allows explicit permission choices: %j", (response, expected) => {
    expect(parsePermissionReply(response)).toBe(expected);
  });
});
