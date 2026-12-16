import { elisionNotice } from "./runtimeStreamRetentionPolicy";

export {
  HEAD_CHARS,
  TAIL_CHARS,
  elisionNotice,
  utf16SafeSliceEnd,
} from "./runtimeStreamRetentionPolicy";

/** Drop a trailing partial line so the notice can start on its own line. */
function withoutTrailingPartialLine(text: string): string {
  if (text.length === 0 || text.endsWith("\n")) return text;
  const lastBreak = text.lastIndexOf("\n");
  return lastBreak < 0 ? text : text.slice(0, lastBreak + 1);
}

/** Drop a leading partial line so retained output resumes at a line start. */
function withoutLeadingPartialLine(text: string): string {
  if (text.length === 0) return text;
  const firstBreak = text.indexOf("\n");
  return firstBreak < 0 ? text : text.slice(firstBreak + 1);
}

/**
 * Join a retained head and tail with the elision notice between them.
 */
export function joinWithElision(head: string, tail: string, elidedChars: number): string {
  if (elidedChars <= 0) return `${head}${tail}`;
  const alignedHead = withoutTrailingPartialLine(head);
  const alignedTail = withoutLeadingPartialLine(tail);
  const lead = alignedHead.length === 0 || alignedHead.endsWith("\n") ? "" : "\n";
  return `${alignedHead}${lead}${elisionNotice(elidedChars)}\n${alignedTail}`;
}
