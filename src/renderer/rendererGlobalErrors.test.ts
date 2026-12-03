import { describe, expect, it } from "vitest";
import {
  isAnonymousEvaluationError,
  isIgnorableRejection,
  isIgnorableWindowError,
  isOpaqueScriptError,
  isResizeObserverLoopError,
  isViewTransitionInvalidStateError,
  isViewTransitionSkippedError,
} from "./rendererGlobalErrors";

const appDocumentUrl = "https://app.poracode.com/";

const shimmerError = () => {
  const error = new Error("Cannot instrument shimmer writes");
  error.stack =
    "Error: Cannot instrument shimmer writes\n    at <anonymous>:4:67\n    at <anonymous>:10:7";
  return error;
};

const shimmerEvent = (filename: string) => {
  const error = shimmerError();
  return new ErrorEvent("error", {
    message: error.message,
    error,
    filename,
    lineno: 4,
    colno: 61,
  });
};

const opaqueScriptErrorEvent = () => new ErrorEvent("error", { message: "Script error." });

const detailedScriptErrorEvent = () => {
  const error = new Error("Script error.");
  return new ErrorEvent("error", {
    message: "Script error.",
    error,
    filename: "http://localhost/app.js",
    lineno: 42,
    colno: 7,
  });
};

const probeError = (stack: string | undefined) => {
  const error = new Error("probe failed");
  if (stack === undefined) delete error.stack;
  else error.stack = stack;
  return error;
};

const probeStacks = [
  "Error: probe failed\n    at <anonymous>:4:67\n    at run (https://app.poracode.com/assets/app.js:10:7)",
  "Error: probe failed\n    at https://app.poracode.com/:4:67",
  "Error: probe failed\n    at eval (eval at run (https://app.poracode.com/assets/app.js:10:7), <anonymous>:4:67)",
  "Error: probe failed",
  undefined,
];

describe("rendererGlobalErrors", () => {
  describe("isAnonymousEvaluationError", () => {
    it.each<[string, string]>([
      [
        "file:///C:/Poracode/resources/app.asar/dist/renderer/index.html",
        "file:///C:/Poracode/resources/app.asar/dist/renderer/index.html",
      ],
      ["https://app.poracode.com/", "https://app.poracode.com/"],
      ["", "http://localhost:3100/"],
    ])("recognizes anonymous diagnostic evaluations with source %j", (filename, documentUrl) => {
      expect(isAnonymousEvaluationError(shimmerEvent(filename), documentUrl)).toBe(true);
    });

    it.each(probeStacks)(
      "keeps sourced or missing stacks fatal with event location: %s",
      (stack) => {
        const event = new ErrorEvent("error", {
          error: probeError(stack),
          filename: appDocumentUrl,
          lineno: 4,
          colno: 67,
        });

        expect(isAnonymousEvaluationError(event, appDocumentUrl)).toBe(false);
      },
    );

    it.each(probeStacks)(
      "keeps sourced or missing stacks fatal without event location: %s",
      (stack) => {
        const event = new ErrorEvent("error", { error: probeError(stack) });

        expect(isAnonymousEvaluationError(event, appDocumentUrl)).toBe(false);
      },
    );

    it.each(["https://app.poracode.com/assets/app.js", "chrome-extension://probe/script.js"])(
      "keeps errors attributed to a different source fatal: %s",
      (filename) => {
        const error = probeError("Error: probe failed\n    at <anonymous>:4:67");
        const event = new ErrorEvent("error", { error, filename });

        expect(isAnonymousEvaluationError(event, appDocumentUrl)).toBe(false);
      },
    );

    it("keeps window errors without an exception fatal", () => {
      const event = new ErrorEvent("error", {
        message: "probe failed",
        filename: appDocumentUrl,
        lineno: 4,
        colno: 67,
      });

      expect(isAnonymousEvaluationError(event, appDocumentUrl)).toBe(false);
    });
  });

  describe("isIgnorableRejection", () => {
    it("an anonymous evaluation Error", () => {
      // Nonfatal evaluation errors must still reach the console and diagnostics.
      expect(isIgnorableRejection(shimmerError())).toBe(false);
    });

    it.each<[string, boolean]>([
      ["Transition was skipped", true],
      ["Fetch aborted", false],
    ])("AbortError DOMException(%j) returns %s", (message, expected) => {
      expect(isIgnorableRejection(new DOMException(message, "AbortError"))).toBe(expected);
    });

    it.each<[string, boolean]>([
      ["Transition was aborted because of invalid state", true],
      ["IndexedDB transaction inactive", false],
    ])("InvalidStateError DOMException(%j) returns %s", (message, expected) => {
      expect(isIgnorableRejection(new DOMException(message, "InvalidStateError"))).toBe(expected);
    });

    it("non-AbortError Error 'Transition was skipped' returns false", () => {
      expect(isIgnorableRejection(new Error("Transition was skipped"))).toBe(false);
    });

    it("non-AbortError string 'Transition was skipped' returns false", () => {
      expect(isIgnorableRejection("Transition was skipped")).toBe(false);
    });
  });

  describe("isIgnorableWindowError", () => {
    it.each(["ResizeObserver loop completed with undelivered notifications.", "Script error."])(
      "ignores message-only event %j",
      (message) => {
        expect(isIgnorableWindowError(new ErrorEvent("error", { message }))).toBe(true);
      },
    );

    it("keeps script errors with actionable exception details fatal", () => {
      expect(isIgnorableWindowError(detailedScriptErrorEvent())).toBe(false);
    });

    it.each([
      "file:///C:/Poracode/resources/app.asar/dist/renderer/index.html",
      "https://app.poracode.com/",
      "",
    ])("keeps anonymous evaluation events with source %j fatal", (filename) => {
      expect(isIgnorableWindowError(shimmerEvent(filename))).toBe(false);
    });
  });

  describe("isOpaqueScriptError", () => {
    it("ignores Safari's opaque 'Script error.' diagnostic", () => {
      expect(isOpaqueScriptError(opaqueScriptErrorEvent())).toBe(true);
    });

    it("keeps script errors with actionable exception details fatal", () => {
      expect(isOpaqueScriptError(detailedScriptErrorEvent())).toBe(false);
    });
  });

  describe("isResizeObserverLoopError", () => {
    it.each<[string, boolean]>([
      ["ResizeObserver loop completed with undelivered notifications.", true],
      ["render failed", false],
    ])("Error(%j) returns %s", (message, expected) => {
      expect(isResizeObserverLoopError(new Error(message))).toBe(expected);
    });

    it("recognizes the 'ResizeObserver loop limit exceeded' string diagnostic", () => {
      expect(isResizeObserverLoopError("ResizeObserver loop limit exceeded")).toBe(true);
    });
  });

  describe("isViewTransitionInvalidStateError", () => {
    it.each<[string, boolean]>([
      ["Transition was aborted because of invalid state", true],
      ["IndexedDB transaction inactive", false],
    ])("InvalidStateError DOMException(%j) returns %s", (message, expected) => {
      expect(
        isViewTransitionInvalidStateError(new DOMException(message, "InvalidStateError")),
      ).toBe(expected);
    });
  });

  describe("isViewTransitionSkippedError", () => {
    it.each<[string, boolean]>([
      ["Transition was skipped", true],
      ["Fetch aborted", false],
    ])("AbortError DOMException(%j) returns %s", (message, expected) => {
      expect(isViewTransitionSkippedError(new DOMException(message, "AbortError"))).toBe(expected);
    });
  });
});
