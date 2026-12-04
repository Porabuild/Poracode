// @vitest-environment node

import { describe, expect, it } from "vitest";
import { detectLanguageFromPath, normalizeHighlightLanguage } from "./languageDetect";

describe("normalizeHighlightLanguage", () => {
  describe("maps markdown class names and aliases onto supported languages", () => {
    it("string (12 chars)", () => {
      expect(normalizeHighlightLanguage("language-css")).toBe("css");
    });

    it("string (11 chars)", () => {
      expect(normalizeHighlightLanguage("language-js")).toBe("javascript");
    });

    it("string (8 chars)", () => {
      expect(normalizeHighlightLanguage("lang-yml")).toBe("yaml");
    });

    it("string (16 chars)", () => {
      expect(normalizeHighlightLanguage("foo language-tsx")).toBe("tsx");
    });

    it("string (23 chars)", () => {
      expect(normalizeHighlightLanguage("language-1:30:AGENTS.md")).toBe("markdown");
    });

    it("path-like string (20 chars)", () => {
      expect(normalizeHighlightLanguage("language-src/App.tsx")).toBe("tsx");
    });
  });

  describe("returns null for empty and unsupported language tokens", () => {
    it("string (9 chars)", () => {
      expect(normalizeHighlightLanguage("language-")).toBeNull();
    });

    it("string (13 chars)", () => {
      expect(normalizeHighlightLanguage("language-text")).toBeNull();
    });

    it("undefined", () => {
      expect(normalizeHighlightLanguage(undefined)).toBeNull();
    });
  });
});

describe("detectLanguageFromPath", () => {
  describe("reuses the same normalization for file extensions", () => {
    it("path-like string (15 chars)", () => {
      expect(detectLanguageFromPath("styles/site.css")).toBe("css");
    });

    it("path-like string (14 chars)", () => {
      expect(detectLanguageFromPath("notes/plan.mdx")).toBe("markdown");
    });

    it("string (14 chars)", () => {
      expect(detectLanguageFromPath("README.unknown")).toBe("plain");
    });
  });
});
