import type { ChatWidth, UiDensity } from "@/shared/settings";

export const DEFAULT_INTERFACE_CONTRAST = 100;
export const SYSTEM_UI_FONT_SENTINEL = "system";
export const CHAT_COLUMN_MAX_WIDTH_CLASS = "max-w-[var(--poracode-chat-max-width,920px)]";
export const CHAT_SHELL_MAX_WIDTH_CLASS = "max-w-[var(--poracode-chat-shell-max-width,1040px)]";

const DEFAULT_SANS_FALLBACK =
  '"Geist", "Inter", "Segoe UI Variable", "Segoe UI", system-ui, sans-serif';
const SYSTEM_SANS_STACK =
  'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI Variable", "Segoe UI", sans-serif';
const DEFAULT_MONO_FALLBACK =
  '"Geist Mono", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace';
// eslint-disable-next-line no-control-regex -- reject C0, DEL, and C1 control characters
const FONT_FAMILY_VALID_RE = /^[^\u0000-\u001f\u007f-\u009f]*$/;
// eslint-disable-next-line no-control-regex -- hex-escape CSS string-breaking and control characters
const CSS_STRING_ESCAPE_RE = /[\\"\u0000-\u001f\u007f-\u009f]/g;
const WIDE_CHAT_SHELL_PX = 1280;

export interface AppearancePreferences {
  chatWidth?: ChatWidth;
  uiDensity?: UiDensity;
  interfaceContrast?: number;
  uiFontFamily?: string;
  codeFontFamily?: string;
  codeWordWrap?: boolean;
}

export function isValidFontFamily(value: unknown): value is string {
  return typeof value === "string" && value.length <= 256 && FONT_FAMILY_VALID_RE.test(value);
}

/** Format a persisted font family as a CSS `<string-token>` safely. */
function formatCssFontFamily(family: string): string {
  const trimmed = family.trim();
  if (!trimmed) return "";
  const escaped = trimmed.replace(
    CSS_STRING_ESCAPE_RE,
    (char) => `\\${char.codePointAt(0)!.toString(16)} `,
  );
  return `"${escaped}"`;
}

export function resolveUiFontStack(uiFontFamily: string | undefined | null): string | null {
  const trimmed = (uiFontFamily ?? "").trim();
  if (!trimmed) return null;
  if (trimmed === SYSTEM_UI_FONT_SENTINEL) return SYSTEM_SANS_STACK;
  return `${formatCssFontFamily(trimmed)}, ${DEFAULT_SANS_FALLBACK}`;
}

export function resolveCodeFontStack(codeFontFamily: string | undefined | null): string | null {
  const trimmed = (codeFontFamily ?? "").trim();
  if (!trimmed) return null;
  return `${formatCssFontFamily(trimmed)}, ${DEFAULT_MONO_FALLBACK}`;
}

export function chatColumnWidthPx(chatWidth: ChatWidth): number | null {
  switch (chatWidth) {
    case "standard":
      return 920;
    case "wide":
      return 1160;
    case "full":
      return null;
  }
}

export function applyAppearancePreferences(root: HTMLElement, prefs: AppearancePreferences): void {
  const chatWidth: ChatWidth = prefs.chatWidth ?? "standard";
  const uiDensity: UiDensity = prefs.uiDensity ?? "comfortable";
  const interfaceContrast =
    typeof prefs.interfaceContrast === "number" && Number.isFinite(prefs.interfaceContrast)
      ? prefs.interfaceContrast
      : DEFAULT_INTERFACE_CONTRAST;

  // Chat width
  if (chatWidth === "full") {
    root.style.setProperty("--poracode-chat-max-width", "100%");
    root.style.setProperty("--poracode-chat-shell-max-width", "100%");
  } else if (chatWidth === "wide") {
    root.style.setProperty("--poracode-chat-max-width", `${chatColumnWidthPx("wide")}px`);
    root.style.setProperty("--poracode-chat-shell-max-width", `${WIDE_CHAT_SHELL_PX}px`);
  } else {
    root.style.removeProperty("--poracode-chat-max-width");
    root.style.removeProperty("--poracode-chat-shell-max-width");
  }

  // UI density
  if (uiDensity === "comfortable") {
    delete root.dataset.uiDensity;
  } else {
    root.dataset.uiDensity = uiDensity;
  }

  // Hairline contrast
  const contrast = Math.min(140, Math.max(80, Math.round(interfaceContrast)));
  if (contrast === DEFAULT_INTERFACE_CONTRAST) {
    root.style.removeProperty("--hairline-soft");
    root.style.removeProperty("--hairline");
    root.style.removeProperty("--hairline-strong");
  } else {
    const delta = contrast - DEFAULT_INTERFACE_CONTRAST;
    const soft = Math.max(1, Number((3 + delta * 0.1).toFixed(1)));
    const base = Math.max(3, Number((9 + delta * 0.2).toFixed(1)));
    const strong = Math.max(6, Number((15 + delta * 0.3).toFixed(1)));
    root.style.setProperty(
      "--hairline-soft",
      `color-mix(in oklab, var(--foreground) ${soft}%, transparent)`,
    );
    root.style.setProperty(
      "--hairline",
      `color-mix(in oklab, var(--foreground) ${base}%, transparent)`,
    );
    root.style.setProperty(
      "--hairline-strong",
      `color-mix(in oklab, var(--foreground) ${strong}%, transparent)`,
    );
  }

  // Typography: set Tailwind's `--font-sans`/`--font-mono` only when the user
  // overrides the default so default diagram/code cell metrics stay untouched.
  const uiFont = resolveUiFontStack(prefs.uiFontFamily);
  if (uiFont) {
    root.style.setProperty("--poracode-font-sans", uiFont);
    root.style.setProperty("--font-sans", uiFont);
  } else {
    root.style.removeProperty("--poracode-font-sans");
    root.style.removeProperty("--font-sans");
  }

  const codeFont = resolveCodeFontStack(prefs.codeFontFamily);
  if (codeFont) {
    root.style.setProperty("--poracode-font-mono", codeFont);
    root.style.setProperty("--font-mono", codeFont);
  } else {
    root.style.removeProperty("--poracode-font-mono");
    root.style.removeProperty("--font-mono");
  }

  // Code word wrap
  if (prefs.codeWordWrap) root.dataset.codeWordWrap = "on";
  else delete root.dataset.codeWordWrap;
}
