import type { ReactNode } from "react";
import { msg } from "@lingui/core/macro";
import { i18n } from "@/renderer/i18n/i18n";

const LONG_ERROR_TITLE_CHARS = 160;
const LONG_ERROR_TITLE_LINES = 4;
const ERROR_PREFIX_MAX_CHARS = 80;
const ERROR_SUMMARY_MAX_CHARS = 140;

type ToastContentParts = {
  title: ReactNode;
  description: ReactNode | undefined;
};

function isLongErrorTitle(text: string): boolean {
  return (
    text.length > LONG_ERROR_TITLE_CHARS || text.split(/\r?\n/).length > LONG_ERROR_TITLE_LINES
  );
}

function truncateSummary(text: string): string {
  if (text.length <= ERROR_SUMMARY_MAX_CHARS) {
    return text;
  }

  return `${text.slice(0, ERROR_SUMMARY_MAX_CHARS - 1).trimEnd()}…`;
}

function deriveLongErrorTitle(text: string): string {
  const firstLine = text
    .split(/\r?\n/)
    .find((line) => line.trim().length > 0)
    ?.trim();
  if (!firstLine) {
    return i18n._(msg`Error`);
  }

  const prefixMatch = firstLine.match(/^([^:\n]{1,80}):\s+/);
  if (prefixMatch?.[1]) {
    return prefixMatch[1].trim();
  }

  return truncateSummary(firstLine);
}

function deriveLongErrorDescription(text: string, title: string): string {
  if (title.length <= ERROR_PREFIX_MAX_CHARS && text.startsWith(`${title}:`)) {
    return text.slice(title.length + 1).trimStart();
  }

  return text;
}

function mergeLongErrorDescription(current: ReactNode | undefined, fallback: string): ReactNode {
  if (current === undefined) {
    return fallback;
  }
  if (typeof current !== "string" || !current.trim()) {
    return current;
  }
  if (current.includes(fallback) || fallback.includes(current)) {
    return current;
  }

  return `${current}\n\n${fallback}`;
}

export function normalizeToastContent(
  variant: ReactNode,
  title: ReactNode,
  description: ReactNode | undefined,
): ToastContentParts {
  if (variant !== "danger" || typeof title !== "string") {
    return { title, description };
  }

  const text = title.trim();
  if (!isLongErrorTitle(text)) {
    return { title, description };
  }

  const nextTitle = deriveLongErrorTitle(text);
  const nextDescription = deriveLongErrorDescription(text, nextTitle);
  return {
    title: nextTitle,
    description: mergeLongErrorDescription(description, nextDescription),
  };
}

export const SHORT_DESCRIPTION_MAX_CHARS = 80;
const SHORT_ACTION_WITH_DESCRIPTION_MAX_CHARS = 10;
const SHORT_ACTION_WITHOUT_DESCRIPTION_MAX_CHARS = 14;

/** Returns whether a toast description carries visible content. */
export function hasToastDescription(description: ReactNode | undefined): boolean {
  return description !== undefined && description !== null && description !== "";
}

/** Returns whether a toast description is a single short line suitable for inline actions. */
export function isShortSingleLineDescription(description: ReactNode | undefined): boolean {
  return (
    typeof description === "string" &&
    !description.includes("\n") &&
    description.length <= SHORT_DESCRIPTION_MAX_CHARS
  );
}

export function getToastActionLabel(
  actionProps: { children?: unknown } | undefined,
): string | undefined {
  const children = actionProps?.children;
  if (typeof children !== "string") {
    return undefined;
  }
  const trimmed = children.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

// Mark copy-details actions out-of-band so localized labels resolve as icon buttons
// across all languages without coupling to English string prefixes.
const copyToastActionProps = new WeakSet<object>();

/** Marks a toast's `actionProps` object as a compact header copy action. */
export function withCopyToastAction<T extends object>(actionProps: T): T {
  copyToastActionProps.add(actionProps);
  return actionProps;
}

export function isCopyToastAction(actionProps: unknown, actionLabel: string | undefined): boolean {
  if (
    typeof actionProps === "object" &&
    actionProps !== null &&
    copyToastActionProps.has(actionProps)
  ) {
    return true;
  }
  return actionLabel?.toLowerCase().startsWith("copy") ?? false;
}

/** Full, untruncated text of an error toast for the default copy button. */
export function getErrorToastCopyText(
  variant: ReactNode,
  title: ReactNode,
  description: ReactNode | undefined,
): string | undefined {
  if (variant !== "danger") return undefined;
  const parts = [title, description]
    .filter((part): part is string => typeof part === "string")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  return parts.length > 0 ? parts.join("\n\n") : undefined;
}

export function shouldInlineToastAction(
  actionLabel: string | undefined,
  description: ReactNode | undefined,
): boolean {
  if (actionLabel === undefined || actionLabel.length === 0) {
    return false;
  }
  if (!hasToastDescription(description)) {
    return actionLabel.length <= SHORT_ACTION_WITHOUT_DESCRIPTION_MAX_CHARS;
  }
  return (
    actionLabel.length <= SHORT_ACTION_WITH_DESCRIPTION_MAX_CHARS &&
    isShortSingleLineDescription(description)
  );
}

// `@heroui/react` `createContent` drops unknown top-level toast options such as `onPress`,
// so thread notifications key their body press callback off `actionProps` instead.
const toastBodyPressByActionProps = new WeakMap<object, () => void>();

/** Associates a notification-body press callback with a toast's `actionProps` object. */
export function withToastBodyPress<T extends object>(actionProps: T, onPress: () => void): T {
  toastBodyPressByActionProps.set(actionProps, onPress);
  return actionProps;
}

/** Resolves the toast-body press callback attached to `actionProps`. */
export function getToastBodyPress(rawActionProps: unknown): (() => void) | undefined {
  if (typeof rawActionProps === "object" && rawActionProps !== null) {
    return toastBodyPressByActionProps.get(rawActionProps);
  }
  return undefined;
}
