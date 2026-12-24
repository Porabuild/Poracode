import { describe, expect, it, vi } from "vitest";
import {
  SHORT_DESCRIPTION_MAX_CHARS,
  getErrorToastCopyText,
  getToastActionLabel,
  getToastBodyPress,
  hasToastDescription,
  isCopyToastAction,
  isShortSingleLineDescription,
  normalizeToastContent,
  shouldInlineToastAction,
  withCopyToastAction,
  withToastBodyPress,
} from "./toastContent";

describe("normalizeToastContent", () => {
  it("keeps short danger titles unchanged", () => {
    expect(normalizeToastContent("danger", "Unable to open file", undefined)).toEqual({
      title: "Unable to open file",
      description: undefined,
    });
  });

  it("splits long prefixed danger messages into title and scrollable description", () => {
    const detail = "Corepack is about to download pnpm. ".repeat(12);

    expect(normalizeToastContent("danger", `Update error: ${detail}`, undefined)).toEqual({
      title: "Update error",
      description: detail.trimEnd(),
    });
  });

  it("uses the first line as a bounded title for multiline danger messages", () => {
    const message = [
      "Pre-commit hook failed",
      "husky - ~/.huskyrc is DEPRECATED",
      "node:internal/modules/esm/utils:231",
      "TypeError [ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING]",
      "Node.js v20.12.2",
    ].join("\n");

    expect(normalizeToastContent("danger", message, undefined)).toEqual({
      title: "Pre-commit hook failed",
      description: message,
    });
  });

  it("keeps existing descriptions while moving long danger titles into details", () => {
    const message = "Update error: " + "detail ".repeat(40);

    expect(normalizeToastContent("danger", message, "Existing details")).toEqual({
      title: "Update error",
      description: `Existing details\n\n${"detail ".repeat(40).trimEnd()}`,
    });
  });

  it("does not duplicate long title text when existing description already contains it", () => {
    const detail = "detail ".repeat(40);
    const message = `Update error: ${detail}`;

    expect(normalizeToastContent("danger", message, detail)).toEqual({
      title: "Update error",
      description: detail,
    });
  });
});

describe("isCopyToastAction", () => {
  it("matches marked copy actions across locales and English copy prefixes", () => {
    const localizedCopy = withCopyToastAction({ children: "Details kopieren" });
    const japaneseCopy = withCopyToastAction({ children: "詳細をコピーする" });

    expect(isCopyToastAction(localizedCopy, "Details kopieren")).toBe(true);
    expect(isCopyToastAction(japaneseCopy, "詳細をコピーする")).toBe(true);
    expect(isCopyToastAction(undefined, "Copy details")).toBe(true);
    expect(isCopyToastAction(undefined, "copy")).toBe(true);
    expect(isCopyToastAction({ children: "Open" }, "Open")).toBe(false);
    expect(isCopyToastAction(undefined, undefined)).toBe(false);
  });
});

describe("getErrorToastCopyText", () => {
  it("joins the text parts of error toasts and ignores everything else", () => {
    expect(getErrorToastCopyText("danger", "Push failed", "remote: rejected\nerror")).toBe(
      "Push failed\n\nremote: rejected\nerror",
    );
    expect(getErrorToastCopyText("danger", ["node title"], "details")).toBe("details");
    expect(getErrorToastCopyText("danger", " ", undefined)).toBeUndefined();
    expect(getErrorToastCopyText("warning", "Careful", "details")).toBeUndefined();
  });
});

describe("hasToastDescription / isShortSingleLineDescription", () => {
  it("classifies empty, short single-line, multiline, and overlong descriptions", () => {
    expect(hasToastDescription(undefined)).toBe(false);
    expect(hasToastDescription("")).toBe(false);
    expect(hasToastDescription("Finished · poracode")).toBe(true);

    expect(isShortSingleLineDescription("Finished · poracode")).toBe(true);
    expect(isShortSingleLineDescription("x".repeat(SHORT_DESCRIPTION_MAX_CHARS))).toBe(true);
    expect(isShortSingleLineDescription("x".repeat(SHORT_DESCRIPTION_MAX_CHARS + 1))).toBe(false);
    expect(isShortSingleLineDescription("Line 1\nLine 2")).toBe(false);
  });
});

describe("shouldInlineToastAction", () => {
  it("inlines only bounded short action labels when there is no description", () => {
    expect(shouldInlineToastAction("Open settings", undefined)).toBe(true);
    expect(shouldInlineToastAction("Stash & Pull", "")).toBe(true);
    expect(shouldInlineToastAction("Ouvrir les paramètres", undefined)).toBe(false);
    expect(shouldInlineToastAction("Schowaj (stash) i pobierz (pull)", "")).toBe(false);
    expect(shouldInlineToastAction(undefined, undefined)).toBe(false);
  });

  it("inlines short labels beside short single-line descriptions", () => {
    expect(shouldInlineToastAction("Open", "Finished · poracode")).toBe(true);
    expect(shouldInlineToastAction("Retry", "Connection lost")).toBe(true);
  });

  it("moves longer actions or multiline/long descriptions to the footer", () => {
    expect(
      shouldInlineToastAction(
        "Open Settings",
        "Enable microphone access in your system settings, then try again.",
      ),
    ).toBe(false);
    expect(shouldInlineToastAction("Open", "Line 1\nLine 2")).toBe(false);
    expect(shouldInlineToastAction("Open", "x".repeat(SHORT_DESCRIPTION_MAX_CHARS + 1))).toBe(
      false,
    );
  });
});

describe("withToastBodyPress / getToastBodyPress", () => {
  it("resolves body press callbacks keyed off actionProps without extra own properties", () => {
    const onPress = vi.fn<() => void>();
    const actionProps = withToastBodyPress(
      { children: "Open", onPress, variant: "secondary" },
      onPress,
    );

    expect(getToastActionLabel({ children: "   " })).toBeUndefined();
    expect(getToastActionLabel({ children: " Open " })).toBe("Open");
    expect(Object.keys(actionProps)).toEqual(["children", "onPress", "variant"]);
    expect(getToastBodyPress(actionProps)).toBe(onPress);
    expect(getToastBodyPress({ ...actionProps })).toBeUndefined();
    expect(getToastBodyPress(undefined)).toBeUndefined();
  });
});
// @vitest-environment node
