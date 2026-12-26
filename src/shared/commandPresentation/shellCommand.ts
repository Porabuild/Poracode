import { splitShellWords } from "./shellSyntax";

const MAX_TITLE_LEN = 120;

const MAX_COMMAND_CACHE_ENTRIES = 512;

const extractedCommandCache = new Map<string, string>();

export function summarizeShellCommand(full: string): string {
  return finalizeTitle(readCachedExtractedCommand(full));
}

export function readCachedExtractedCommand(full: string): string {
  const cached = extractedCommandCache.get(full);
  if (cached !== undefined) {
    extractedCommandCache.delete(full);
    extractedCommandCache.set(full, cached);
    return cached;
  }
  const command = extractShellCommand(full);
  extractedCommandCache.set(full, command);
  trimCommandCache(extractedCommandCache);
  return command;
}

export function extractShellCommand(full: string): string {
  const s = full.trim().replace(/\r\n/g, "\n");
  if (!s) return "(command)";

  let work = s;
  for (let i = 0; i < 4; i++) {
    const fromPs = extractPowerShellQuotedCommand(work);
    if (fromPs) return collapseWhitespace(fromPs.trim());

    const fromAnyQuote = extractDashCQuoted(work);
    if (fromAnyQuote) return collapseWhitespace(fromAnyQuote.trim());

    const nextAmp = stripLeadingCdAnd(work);
    const nextSemi = stripLeadingCdSemicolon(work);
    const next = nextAmp !== work ? nextAmp : nextSemi !== work ? nextSemi : work;
    if (next === work) break;
    work = next;
  }

  const command = skipEnvironmentSetup(work);
  if (command !== work) return collapseWhitespace(command);

  const tail = lastAmpersandSegment(work);
  if (tail && tail.length < work.length) {
    const nested = extractPowerShellQuotedCommand(tail) ?? extractDashCQuoted(tail) ?? null;
    if (nested) return collapseWhitespace(nested.trim());
    if (!looksLikeBareExecutable(tail)) return collapseWhitespace(tail.trim());
  }

  return collapseWhitespace(work.trim());
}

// Read simple assignment words before flattening newlines or clipping the title.
// An export without a following command is itself the action.
function skipEnvironmentSetup(script: string): string {
  const assignment = /^[A-Za-z_]\w*=(?:[^\s"'\\;&|()<>`]|\\.|'[^']*'|"(?:[^"\\]|\\.)*")*/;
  let rest = script;
  let exporting = false;
  while (rest) {
    const prefix = /^export[ \t]+/.exec(rest);
    if (prefix) {
      exporting = true;
      rest = rest.slice(prefix[0].length);
    }
    const word = assignment.exec(rest);
    if (!word) return exporting || /^[#;&|<>]/.test(rest) ? script : rest;
    rest = rest.slice(word[0].length);
    const separator = /^[ \t]*(?:;|&&|\n)\s*/.exec(rest);
    if (separator) {
      rest = rest.slice(separator[0].length);
      exporting = false;
    } else if (/^[ \t]/.test(rest)) {
      rest = rest.replace(/^[ \t]+/, "");
    } else {
      return script;
    }
  }
  return script;
}

export function finalizeTitle(s: string): string {
  const t = collapseWhitespace(s.trim());
  if (t.length <= MAX_TITLE_LEN) return t;
  return `${t.slice(0, MAX_TITLE_LEN - 1)}…`;
}

function collapseWhitespace(s: string): string {
  return s.replace(/\s+/g, " ");
}

function extractPowerShellQuotedCommand(s: string): string | null {
  const re = /-Command\s+'((?:''|[^'])*)'/i;
  const m = re.exec(s);
  if (m?.[1] != null) {
    const next = s[m.index + m[0].length];
    if (next === "'" || next === '"') {
      const joined = extractPowerShellCommandShellWord(s);
      if (joined) return joined;
    }
    return m[1]!.replace(/''/g, "'");
  }
  const reDq = /-Command\s+"((?:\\.|[^"\\])*)"/i;
  const m2 = reDq.exec(s);
  if (m2?.[1] != null) return unescapePosixDoubleQuoted(m2[1]);
  return null;
}

function unescapePosixDoubleQuoted(s: string): string {
  return s.replace(/\\([$`"\\])/g, "$1");
}

function extractPowerShellCommandShellWord(s: string): string | null {
  const words = splitShellWords(s);
  const commandIndex = words.findIndex((word) => word.toLowerCase() === "-command");
  const command = commandIndex >= 0 ? words[commandIndex + 1] : undefined;
  return command && command.trim().length > 0 ? command : null;
}

function extractDashCQuoted(s: string): string | null {
  // Other interpreters also accept -c, but their assignments are program text.
  function scriptTitle(prefix: string, script: string): string {
    return /(?:^|[\s/])(?:ba|da|k|z|a)?sh["']?\s*$/.test(prefix)
      ? skipEnvironmentSetup(script.trim())
      : script;
  }
  const reSq = /(?:^|[\s;])-[A-Za-z]*c\s+'((?:\\.|[^'])*)'/i;
  const m = reSq.exec(s);
  if (m?.[1] != null) {
    const end = m.index + m[0].length;
    // Shell-escaped apostrophes can split one script across adjacent quotes.
    if (s[end] === '"' || s[end] === "'") {
      const joined = splitShellWords(s.slice(end - m[1].length - 2))[0];
      if (joined) return scriptTitle(s.slice(0, m.index), joined);
    }
    return scriptTitle(s.slice(0, m.index), m[1].replace(/\\'/g, "'"));
  }
  const reDq = /(?:^|[\s;])-[A-Za-z]*c\s+"((?:\\.|[^"\\])*)"/i;
  const m2 = reDq.exec(s);
  if (m2?.[1] != null) return scriptTitle(s.slice(0, m2.index), m2[1].replace(/\\"/g, '"'));
  return null;
}

function stripLeadingCdAnd(s: string): string {
  return s.replace(/^\s*cd\s+(?:"[^"]*"|'[^']*'|[^&]+?)\s*&&\s*/i, "").trim();
}

function stripLeadingCdSemicolon(s: string): string {
  return s.replace(/^\s*cd\s+(?:"[^"]*"|'[^']*'|[^;]+?)\s*;\s*/i, "").trim();
}

function lastAmpersandSegment(s: string): string | null {
  const parts = s.split(/\s+&&\s+/);
  if (parts.length < 2) return null;
  return parts[parts.length - 1]!.trim();
}

function looksLikeBareExecutable(segment: string): boolean {
  const t = segment.trim();
  return /^"[^"]+\.(exe|bat|cmd)"/i.test(t) && !/\s-Command\b/i.test(t) && !/\s-c\s/i.test(t);
}

function trimCommandCache<T>(cache: Map<string, T>): void {
  while (cache.size > MAX_COMMAND_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) return;
    cache.delete(oldest);
  }
}

export function basenameFromPath(path: string): string {
  return path.split(/[/\\]/).pop() ?? path;
}

export function scopeDisplayPath(path: string): string {
  return isAbsoluteScopePath(path) ? basenameFromPath(path) : path;
}

function isAbsoluteScopePath(path: string): boolean {
  return (
    /^[A-Za-z]:[\\/]/.test(path) ||
    path.startsWith("/") ||
    path.startsWith("\\\\") ||
    path.startsWith("~")
  );
}
