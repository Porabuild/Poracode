import { mimeForPath } from "@/shared/promptContent";

export type ProjectPathRef =
  | { kind: "file"; path: string; line?: number; endLine?: number }
  | { kind: "folder"; path: string };

const PATH_EXTENSION_RE =
  /\.(tsx?|jsx?|mjs|cjs|json|mdx?|css|scss|rs|go|py|toml|yaml|yml|vue|svelte|html?|txt|pdf|pptx?|docx?|xlsx?|csv|tsv|png|jpe?g|gif|webp|svg)$/i;

// Consume ellipsis segments as part of the candidate so rejecting an abbreviated
// path cannot leave a suffix (e.g. `/report.ts` in `src/…/report.ts`) clickable.
export const PROJECT_PATH_TOKEN_SOURCE = String.raw`(?<![A-Za-z0-9_:/@.…\\-])(\/?(?:(?:[A-Za-z0-9_@.][A-Za-z0-9_@.-]*|…+)(?:[\\/](?:[A-Za-z0-9_@.-]+|…+))+|[A-Za-z0-9_@-][A-Za-z0-9_@.-]*\.[A-Za-z][A-Za-z0-9-]*))(?::(\d+)(?:-\d+)?)?`;

interface ParseOptions {
  /**
   * Top-level entry names of the active project. When provided, the parser
   * requires the candidate's first segment to match one — this prevents false
   * positives like `@tanstack/react-virtual` (an npm package, not a folder) or
   * any other `foo/bar` token that happens to look path-shaped. Pass `undefined`
   * to skip this check (legacy callers, tests).
   */
  rootNames?: ReadonlySet<string> | undefined;
}

/**
 * Recognize a project path with an optional `:<line>` or `:<start>-<end>` suffix.
 * Distinguishes files (extension or `:line`) from folders (separator with a
 * non-extension last segment, or trailing slash). Returns null for plain
 * words, URLs, or `name:digits` shapes that don't look like file paths.
 *
 * When `rootNames` is supplied, the candidate's first path segment must be a
 * known top-level entry; otherwise the candidate is rejected. This prevents
 * non-path tokens like `@tanstack/react-virtual` from chipping.
 */
export function parseProjectPathRef(s: string, options: ParseOptions = {}): ProjectPathRef | null {
  const t = s.trim();
  if (t.length < 2 || /\s/.test(t)) return null;

  const lineMatch = t.match(/^(.+):(\d+)(?:-(\d+))?$/);
  const candidate = lineMatch ? lineMatch[1]! : t;
  // Reject explicit URL schemes (http:, javascript:, blob:, data:, etc.)
  // while keeping Windows drive paths (`C:\...`, `D:/...`) intact.
  if (/^[a-z][a-z\d+.-]*:/iu.test(candidate) && !/^[a-z]:[\\/]/iu.test(candidate)) return null;
  const hasSeparator = candidate.includes("/") || candidate.includes("\\");
  const hasExtension =
    PATH_EXTENSION_RE.test(candidate) || mimeForPath(candidate)?.startsWith("video/") === true;
  const segments = candidate.split(/[\\/]/).filter(Boolean);
  // Model prose often abbreviates paths as `/var/...` or `src/…/file.ts`.
  // These do not identify an entry that the editor or file tree can open.
  if (segments.some((segment) => /^(?:\.{3,}|…+)$/.test(segment))) return null;
  const firstSegment = segments[0] ?? "";
  const lastSegment = segments[segments.length - 1] ?? "";
  const isDotfile = lastSegment.startsWith(".") && !/^\.+$/.test(lastSegment);
  const trailingSeparator = /[\\/]$/.test(candidate);

  if (!hasSeparator && !hasExtension) return null;

  const isAbsolutePosix = candidate.startsWith("/");
  if (options.rootNames && hasSeparator && !isAbsolutePosix) {
    if (firstSegment === "" || !options.rootNames.has(firstSegment)) return null;
  }

  if (lineMatch && Number.isFinite(Number.parseInt(lineMatch[2]!, 10))) {
    const line = Number.parseInt(lineMatch[2]!, 10);
    const endLine = lineMatch[3] ? Number.parseInt(lineMatch[3], 10) : undefined;
    if (line > 0) {
      return endLine && endLine > line
        ? { kind: "file", path: candidate, line, endLine }
        : { kind: "file", path: candidate, line };
    }
  }

  if (trailingSeparator) {
    const cleaned = candidate.replace(/[\\/]+$/, "");
    return cleaned ? { kind: "folder", path: cleaned } : null;
  }
  if (hasExtension || isDotfile) {
    return { kind: "file", path: candidate };
  }
  // Folder fallback (no extension, no trailing slash). For non-absolute paths
  // the rootNames guard above already required the first segment to be a
  // real project entry. For absolute paths, apply the same check here so
  // slash commands like `/plan` (whose first segment isn't a project root)
  // don't get chipped as folders.
  if (isAbsolutePosix && options.rootNames && !options.rootNames.has(firstSegment)) {
    return null;
  }
  return { kind: "folder", path: candidate };
}

/**
 * Chat variant for auto-detected prose tokens and relative link destinations.
 * Without the project's root names there is nothing to verify a folder against
 * (Home threads), so prose such as `$10/month`, `and/or`, or `/plan` would
 * become a folder chip that opens nothing. Files keep their chip: an extension
 * or `:line` suffix is evidence on its own.
 */
export function parseChatPathRef(
  token: string,
  rootNames: ReadonlySet<string> | undefined,
): ProjectPathRef | null {
  const ref = parseProjectPathRef(token, { rootNames });
  return ref?.kind === "folder" && !rootNames ? null : ref;
}
