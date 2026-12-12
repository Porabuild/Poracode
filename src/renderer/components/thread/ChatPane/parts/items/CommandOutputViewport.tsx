import { CodeBlock } from "./CodeBlock";
import type { ViewportLanguage } from "./languageDetect";

const viewportClass =
  "max-h-[min(24rem,50vh)] overflow-auto [scrollbar-gutter:stable] font-mono leading-snug whitespace-pre-wrap break-words";

/**
 * Bound for command / PTY text rendered in a viewport. Streaming commands can
 * grow into millions of UTF-16 units; re-stripping and re-joining that on every
 * batch is what stalls the renderer, so only the newest tail is displayed.
 */
export const MAX_COMMAND_OUTPUT_CHARS = 131_072;

/**
 * Keep the newest `maxChars` tail, starting on a line boundary when the cut
 * lands mid-line. A partial leading line could also start inside an ANSI
 * escape sequence, so dropping it keeps escape handling deterministic.
 */
export function boundedCommandOutputTail(
  text: string,
  maxChars = MAX_COMMAND_OUTPUT_CHARS,
): string {
  if (text.length <= maxChars) return text;
  const start = text.length - maxChars;
  const tail = text.slice(start);
  if (text.charCodeAt(start - 1) === 10) return tail;
  const firstNewline = tail.indexOf("\n");
  return firstNewline >= 0 ? tail.slice(firstNewline + 1) : tail;
}

interface CommandOutputViewportProps {
  text: string;
  /** Selects the syntax-highlighter; `"plain"` renders an unstyled `<pre>`. */
  language?: ViewportLanguage;
}

/** Scrollable command / PTY text (bounded tail; no line windowing). */
export function CommandOutputViewport({ text, language = "plain" }: CommandOutputViewportProps) {
  const boundedText = boundedCommandOutputTail(text);
  if (language === "plain") {
    return <pre className={`${viewportClass} text-foreground-muted`}>{boundedText}</pre>;
  }
  return <CodeBlock text={boundedText} lang={language} className={viewportClass} />;
}
