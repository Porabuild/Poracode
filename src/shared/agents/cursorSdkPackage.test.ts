import { describe, expect, it } from "vitest";
import {
  CURSOR_SDK_INSTALL_SPEC,
  CURSOR_SDK_SUPPORTED_RANGE,
  cursorSdkExactPackageSpec,
  isSupportedCursorSdkPackageVersion,
} from "./cursorSdkPackage";

describe("Grok Build SDK package policy", () => {
  it("uses the qualified fresh-install floor and still loads older supported releases", () => {
    expect(CURSOR_SDK_INSTALL_SPEC).toBe("@cursor/sdk@^1.5.3");
    expect(CURSOR_SDK_SUPPORTED_RANGE).toBe(">=1.0.38 <2.0.0");
    expect(isSupportedCursorSdkPackageVersion("1.0.38")).toBe(true);
    expect(isSupportedCursorSdkPackageVersion("1.0.37")).toBe(false);
  });

  it("uses exact stable releases inside the supported major for updates", () => {
    expect(cursorSdkExactPackageSpec("v1.5.3")).toBe("@cursor/sdk@1.5.3");
    expect(cursorSdkExactPackageSpec("1.99.0")).toBe("@cursor/sdk@1.99.0");
    expect(cursorSdkExactPackageSpec("1.5.3-beta.1")).toBeUndefined();
    expect(cursorSdkExactPackageSpec("2.0.0")).toBeUndefined();
  });
});
