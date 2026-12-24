/// <reference types="@testing-library/jest-dom/vitest" />
import { createRequire } from "node:module";
import { afterEach, expect, vi } from "vitest";
import type * as JestDomMatchers from "@testing-library/jest-dom/matchers";
// Side-effect import: loads + activates the source ("en") catalog so Lingui
// macros resolve in tests. Components rendered under test still need to be
// wrapped in an I18nProvider — use `renderWithI18n` from @/renderer/testUtils/i18n.
import "@/renderer/i18n/i18n";

const require = createRequire(import.meta.url);
const matchers = require("@testing-library/jest-dom/matchers") as typeof JestDomMatchers;
expect.extend(matchers);

// React Aria 3.53 calls the bare global `CSS.escape` when a Modal mounts
// (meta lookup in runAfterKeyboard). Vitest copies jsdom's CSS namespace
// onto the Node global, where jsdom's brand check rejects the call, so
// install the spec algorithm as a plain unbound-safe function.
if (typeof window !== "undefined") {
  const cssEscape = (value: string): string => {
    const string = String(value);
    let result = "";
    for (let i = 0; i < string.length; i++) {
      const char = string[i]!;
      const code = char.charCodeAt(0);
      if (code === 0x0000) {
        result += "\uFFFD";
      } else if ((code >= 0x0001 && code <= 0x001f) || code === 0x007f) {
        result += `\\${code.toString(16)} `;
      } else if (i === 0 && code >= 0x0030 && code <= 0x0039) {
        result += `\\${code.toString(16)} `;
      } else if (i === 0 && char === "-" && string.length === 1) {
        result += "\\-";
      } else if (i === 1 && code >= 0x0030 && code <= 0x0039 && string[0] === "-") {
        result += `\\${code.toString(16)} `;
      } else if (
        code >= 0x0080 ||
        char === "-" ||
        char === "_" ||
        (code >= 0x0030 && code <= 0x0039) ||
        (code >= 0x0041 && code <= 0x005a) ||
        (code >= 0x0061 && code <= 0x007a)
      ) {
        result += char;
      } else {
        result += `\\${char}`;
      }
    }
    return result;
  };
  const cssNamespace = (window.CSS ?? {}) as { escape?: (value: string) => string };
  cssNamespace.escape = cssEscape;
  Object.defineProperty(window, "CSS", { configurable: true, writable: true, value: cssNamespace });
  Object.defineProperty(globalThis, "CSS", {
    configurable: true,
    writable: true,
    value: cssNamespace,
  });
}

if (typeof globalThis.ResizeObserver === "undefined") {
  globalThis.ResizeObserver = class ResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}

// HeroUI Tabs' shared-element indicator reads the Web Animations API, which
// jsdom does not implement.
if (typeof Element !== "undefined" && typeof Element.prototype.getAnimations !== "function") {
  Object.defineProperty(Element.prototype, "getAnimations", {
    configurable: true,
    writable: true,
    value: () => [],
  });
}

// Replace jsdom's own matchMedia, which evaluates queries against a fixed
// 1024 x 768 desktop screen. Suites choose their layout by overriding this stub.
if (typeof window !== "undefined") {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    writable: true,
    value: (query: string) => ({
      matches: query.includes("dark"),
      media: query,
      onchange: null,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      addListener: () => undefined,
      removeListener: () => undefined,
      dispatchEvent: () => false,
    }),
  });
}

// Cancel pending writes, wait for any in-flight write, and dispose composer
// draft storage instances created during a test before jsdom tears down
// window/localStorage, without eagerly importing the draft storage module graph
// into unrelated renderer suites.
const COMPOSER_DRAFT_TEST_CLEANUP_KEY = Symbol.for("poracode.test.composerDraftStorageCleanup");
type ComposerDraftTestCleanup = () => Promise<void>;
const composerDraftTestCleanups = new Set<ComposerDraftTestCleanup>();
(
  globalThis as typeof globalThis & {
    [COMPOSER_DRAFT_TEST_CLEANUP_KEY]?: Set<ComposerDraftTestCleanup>;
  }
)[COMPOSER_DRAFT_TEST_CLEANUP_KEY] = composerDraftTestCleanups;

afterEach(async () => {
  if (composerDraftTestCleanups.size === 0) return;
  if (typeof indexedDB !== "undefined" && vi.isFakeTimers()) vi.useRealTimers();
  const entries = [...composerDraftTestCleanups];
  let firstError: unknown;
  for (const cleanup of entries) {
    try {
      await cleanup();
    } catch (error) {
      firstError ??= error;
    }
  }
  if (firstError !== undefined) {
    throw firstError instanceof Error
      ? firstError
      : new Error("Composer draft test teardown failed.", { cause: firstError });
  }
});
