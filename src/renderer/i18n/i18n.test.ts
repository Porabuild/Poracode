import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { bootstrapAppLocaleFromCache, dynamicActivate, i18n } from "./i18n";

const CACHE_KEY = "poracode-shared-settings";

describe("bootstrapAppLocaleFromCache", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(async () => {
    localStorage.clear();
    // Restore the source locale so sibling tests render in English.
    await dynamicActivate("en");
  });

  it("activates the explicit cached locale before mount", async () => {
    localStorage.setItem(CACHE_KEY, JSON.stringify({ locale: "es" }));
    await bootstrapAppLocaleFromCache();
    expect(i18n.locale).toBe("es");
    expect(document.documentElement.lang).toBe("es");
  });

  it("keeps the document language on the newest locale even when an import finishes late", async () => {
    await Promise.all([dynamicActivate("ja"), dynamicActivate("en")]);
    expect(document.documentElement.lang).toBe("en");
    expect(i18n.locale).toBe("en");
    await dynamicActivate("zh-CN");
    expect(document.documentElement.lang).toBe("zh-CN");
  });

  it("falls back to the source locale when no cache exists", async () => {
    await bootstrapAppLocaleFromCache();
    expect(i18n.locale).toBe("en");
  });

  it("resolves a non-string locale value to the source locale", async () => {
    localStorage.setItem(CACHE_KEY, JSON.stringify({ locale: 123 }));
    await bootstrapAppLocaleFromCache();
    expect(i18n.locale).toBe("en");
  });

  it("ignores a malformed cache without throwing", async () => {
    localStorage.setItem(CACHE_KEY, "{not json");
    await expect(bootstrapAppLocaleFromCache()).resolves.toBeUndefined();
    expect(i18n.locale).toBe("en");
  });
});

it("loads every Blood-only message in every locale", async () => {
  const { SUPPORTED_LOCALES } = await import("@/shared/locale");
  const { bloodMessages } = await import("./bloodMessages");
  try {
    expect(bloodMessages).toHaveLength(40);
    for (const locale of SUPPORTED_LOCALES) {
      await dynamicActivate(locale);
      expect(document.documentElement.lang).toBe(locale);
      for (const descriptor of bloodMessages) {
        expect(i18n.messages[descriptor.id], `${locale}: ${descriptor.id}`).toBeDefined();
      }
    }
  } finally {
    await dynamicActivate("en");
  }
});
