import { describe, expect, it } from "vitest";
import { resolveAiLanguageName, resolveLocale } from "./locale";

describe("resolveLocale", () => {
  it("returns an explicit supported locale", () => {
    expect(resolveLocale("ja", ["en-US"])).toBe("ja");
  });

  it("matches the exact regional system locale zh-CN", () => {
    expect(resolveLocale("system", ["zh-CN"])).toBe("zh-CN");
  });

  it("matches the exact regional system locale pt-BR", () => {
    expect(resolveLocale("system", ["pt-BR"])).toBe("pt-BR");
  });

  it("falls back from de-AT to the base locale de", () => {
    expect(resolveLocale("system", ["de-AT"])).toBe("de");
  });

  it("falls back from uk-UA to the base locale uk", () => {
    expect(resolveLocale("system", ["uk-UA"])).toBe("uk");
  });

  it("falls back from zh-Hans-CN to the regional locale zh-CN", () => {
    expect(resolveLocale("system", ["zh-Hans-CN"])).toBe("zh-CN");
  });

  it("falls back from pt-PT to the regional locale pt-BR", () => {
    expect(resolveLocale("system", ["pt-PT"])).toBe("pt-BR");
  });

  it("falls back to the source locale when no preferred language is supported", () => {
    expect(resolveLocale("system", ["it-IT"])).toBe("en");
  });

  it("matches a system locale regardless of case", () => {
    expect(resolveLocale("system", ["DE"])).toBe("de");
  });

  it("matches a system locale with an underscore separator", () => {
    expect(resolveLocale("system", ["pt_BR"])).toBe("pt-BR");
  });

  it("trims whitespace around a system locale", () => {
    expect(resolveLocale("system", [" de "])).toBe("de");
  });

  it("tries the next preference after an unsupported locale", () => {
    expect(resolveLocale("system", ["it-IT", "de-DE"])).toBe("de");
  });
});

describe("resolveAiLanguageName", () => {
  it("returns undefined for an explicit English selection (no directive needed)", () => {
    expect(resolveAiLanguageName("en", "system", ["de-DE"])).toBeUndefined();
  });

  it("returns German for the pinned de language", () => {
    expect(resolveAiLanguageName("de", "system", ["en-US"])).toBe("German");
  });

  it("returns Russian for the pinned ru language", () => {
    expect(resolveAiLanguageName("ru", "en", ["en-US"])).toBe("Russian");
  });

  it("follows the app locale when set to match-app", () => {
    expect(resolveAiLanguageName("match-app", "de", ["en-US"])).toBe("German");
  });

  it("resolves match-app through the OS locale when the app locale is system", () => {
    expect(resolveAiLanguageName("match-app", "system", ["pt-BR"])).toBe("Brazilian Portuguese");
  });

  it("returns undefined for match-app resolved from a system en-US locale", () => {
    expect(resolveAiLanguageName("match-app", "system", ["en-US"])).toBeUndefined();
  });

  it("returns undefined for match-app resolved from a pinned en app locale", () => {
    expect(resolveAiLanguageName("match-app", "en", ["de-DE"])).toBeUndefined();
  });
});
