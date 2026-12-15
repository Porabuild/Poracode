import { isImagePath, resolveFileUrlPath, toLocalFileUrl } from "./promptContent";
import { isAbsoluteFsPath } from "./pathUtils";
import { chatVideoFilePath, isChatVideoSource, isVideoPath } from "./chatVideo";
import { chatFileLocalPath, isChatDownloadPath, isChatFileSource } from "./chatFile";

export interface MarkdownLocalImageOptions {
  /** Project / worktree filesystem root for project-relative image paths. */
  projectRoot?: string;
  /**
   * Additional roots for relative image paths (e.g. an agent session media
   * directory). Paths under `images/` or `videos/` try these before projectRoot.
   */
  extraRoots?: readonly string[];
}

/**
 * Rewrite local filesystem image, video, and artifact targets to
 * `poracode-local://` before markdown parse. Required because CommonMark
 * treats `\.` as an escape (mangling Windows paths like `C:\Users\me\.grok\…`),
 * `file://` URLs are rejected by Chromium from the app origin, and relative
 * paths would otherwise 404 against the app origin.
 */
export function rewriteMarkdownLocalImageUrls(
  text: string,
  options?: MarkdownLocalImageOptions,
): string {
  if (!text.includes("](")) return text;
  let fence: { marker: string; length: number; codeIndent: number } | undefined;
  const listIndents: number[] = [];
  let blankLineSeen = true;
  let inIndentedCode = false;
  let prose = "";
  let result = "";
  const currentCodeIndent = () =>
    listIndents.length > 0 ? listIndents[listIndents.length - 1]! + 4 : 4;

  for (const line of text.match(/[^\n]*(?:\n|$)/g) ?? []) {
    if (!line.trim()) {
      result += rewriteLocalResourceProse(prose, options) + line;
      prose = "";
      blankLineSeen = true;
      continue;
    }

    const { cols, index } = leadingIndent(line);
    const trimmedStart = line.slice(index);

    if (fence) {
      result += line;
      if (cols < fence.codeIndent) {
        const closeMatch = /^(`{3,}|~{3,})[ \t]*(?:\r?\n)?$/.exec(trimmedStart);
        if (
          closeMatch &&
          closeMatch[1]![0] === fence.marker &&
          closeMatch[1]!.length >= fence.length
        ) {
          fence = undefined;
          blankLineSeen = true;
          inIndentedCode = false;
        }
      }
      continue;
    }

    if (blankLineSeen) {
      while (listIndents.length > 0 && cols < listIndents[listIndents.length - 1]!) {
        listIndents.pop();
      }
    }

    const codeIndent = currentCodeIndent();
    if ((blankLineSeen || inIndentedCode) && cols >= codeIndent) {
      result += rewriteLocalResourceProse(prose, options) + line;
      prose = "";
      inIndentedCode = true;
      blankLineSeen = false;
      continue;
    }

    inIndentedCode = false;

    const fenceMatch = /^(`{3,}|~{3,})(.*?)(?:\r?\n)?$/.exec(trimmedStart);
    if (fenceMatch && !(fenceMatch[1]![0] === "`" && fenceMatch[2]!.includes("`"))) {
      result += rewriteLocalResourceProse(prose, options) + line;
      prose = "";
      fence = { marker: fenceMatch[1]![0]!, length: fenceMatch[1]!.length, codeIndent };
      blankLineSeen = false;
      continue;
    }

    const listMatch = /^([-+*]|\d{1,9}[.)])([ \t]+|(?=\r?\n|$))/.exec(trimmedStart);
    if (listMatch) {
      while (listIndents.length > 0 && cols < listIndents[listIndents.length - 1]!) {
        listIndents.pop();
      }
      const markerEnd = cols + listMatch[1]!.length;
      const spaceCols = measureSpaceWidth(listMatch[2]!, markerEnd);
      const rest = trimmedStart.slice(listMatch[0].length);
      const contentCol = spaceCols === 0 || spaceCols >= 5 ? markerEnd + 1 : markerEnd + spaceCols;
      listIndents.push(contentCol);
      if (spaceCols >= 5 && rest.trim().length > 0) {
        result += rewriteLocalResourceProse(prose, options) + line;
        prose = "";
        inIndentedCode = true;
        blankLineSeen = false;
        continue;
      }
      prose += line;
      blankLineSeen = rest.trim().length === 0;
      continue;
    }

    prose += line;
    blankLineSeen = false;
  }
  return result + rewriteLocalResourceProse(prose, options);
}

function leadingIndent(line: string): { cols: number; index: number } {
  let cols = 0;
  let index = 0;
  while (index < line.length) {
    const ch = line[index];
    if (ch === " ") {
      cols += 1;
      index += 1;
    } else if (ch === "\t") {
      cols += 4 - (cols % 4);
      index += 1;
    } else {
      break;
    }
  }
  return { cols, index };
}

function measureSpaceWidth(text: string, startCol: number): number {
  let col = startCol;
  for (const ch of text) {
    if (ch === " ") col += 1;
    else if (ch === "\t") col += 4 - (col % 4);
  }
  return col - startCol;
}

function rewriteLocalResourceProse(
  text: string,
  options: MarkdownLocalImageOptions | undefined,
): string {
  if (!text) return text;
  return text.replace(
    /\\[\s\S]|(`+)[\s\S]*?(?<!`)\1(?!`)|(!?\[[^[\]]*(?:\[[^[\]]*\](?!\()[^[\]]*)*\])\((?:<([^>\n]+)>|([^)\n]+))\)/g,
    (
      full,
      code: string | undefined,
      label: string | undefined,
      angleUrl: string | undefined,
      bareUrl: string | undefined,
    ) => {
      if (code || !label) return full;
      const url = (angleUrl ?? bareUrl ?? "").trim();
      let rewritten: string | null = null;
      if (isChatVideoSource(url)) {
        const path = chatVideoFilePath(url);
        rewritten = path ? resolveMarkdownImageUrl(path, options) : null;
      } else if (label.startsWith("!")) {
        if (url && !isVideoPath(url)) {
          rewritten = resolveMarkdownImageUrl(url, options);
        }
      } else {
        rewritten = resolveMarkdownFileUrl(url, options);
      }
      return rewritten ? `${label}(<${rewritten}>)` : full;
    },
  );
}

/**
 * Map a markdown image destination to a renderable local URL, or null when it
 * should be left unchanged (remote / data / already local).
 */
export function resolveMarkdownImageUrl(
  url: string,
  options?: MarkdownLocalImageOptions,
): string | null {
  const trimmed = url.trim();
  if (!trimmed) return null;

  if (
    trimmed.startsWith("poracode-local://") ||
    trimmed.startsWith("lightcode-local://") ||
    trimmed.startsWith("data:") ||
    trimmed.startsWith("blob:") ||
    /^https?:\/\//i.test(trimmed)
  ) {
    return null;
  }

  if (/^file:\/\//i.test(trimmed)) {
    const filePath = resolveFileUrlPath(trimmed);
    if (!filePath || !isAbsoluteFsPath(filePath)) return null;
    if (!isImagePath(filePath) && !isVideoPath(filePath)) return null;
    return toLocalFileUrl(filePath);
  }

  // Windows drive, UNC (`\\` / `//`), or POSIX absolute.
  if (isAbsoluteFsPath(trimmed)) {
    return toLocalFileUrl(trimmed);
  }

  if ((!isImagePath(trimmed) && !isVideoPath(trimmed)) || /^[a-z][a-z\d+.-]*:/i.test(trimmed)) {
    return null;
  }

  const absolute = resolveRelativeImagePath(trimmed, options);
  return absolute ? toLocalFileUrl(absolute) : null;
}

/**
 * Map a plain markdown link destination to a canonical local URL for a
 * download card, or null when it is not a safe local artifact reference.
 * Already-canonical `poracode-local://` hrefs are left unchanged; `file://`
 * is re-canonicalized. Remote URLs and non-artifact extensions stay on the
 * external-link / path-chip routes.
 */
export function resolveMarkdownFileUrl(
  url: string,
  options?: MarkdownLocalImageOptions,
): string | null {
  const trimmed = url.trim();
  if (!trimmed || !isChatFileSource(trimmed)) return null;
  let path = chatFileLocalPath(trimmed);
  if (!path) return null;
  if (/^poracode-local:\/\//iu.test(trimmed)) return null;
  // Markdown link destinations are URLs: decode valid percent encoding once.
  // Typed canonical file paths never pass through here, so literal `%` in
  // on-disk names stays untouched outside this URL context.
  if (!/^file:\/\//iu.test(trimmed)) {
    try {
      path = decodeURIComponent(path);
    } catch {
      return null;
    }
  }
  if (!isChatDownloadPath(path)) return null;
  if (/^file:\/\//iu.test(trimmed)) return toLocalFileUrl(path);

  // Windows drive, UNC (`\\` / `//`), or POSIX absolute.
  if (isAbsoluteFsPath(path)) {
    return toLocalFileUrl(path);
  }

  const absolute = resolveRelativeImagePath(path, options);
  return absolute ? toLocalFileUrl(absolute) : null;
}

/** Session-media style paths (e.g. Grok image_gen) prefer extraRoots over projectRoot. */
function prefersExtraRoots(relativePath: string): boolean {
  const normalized = relativePath.replaceAll("\\", "/").replace(/^\.\//, "");
  return /^(images|videos)\//i.test(normalized);
}

function resolveRelativeImagePath(
  relativePath: string,
  options?: MarkdownLocalImageOptions,
): string | null {
  const projectRoot = options?.projectRoot?.trim();
  const extraRoots = (options?.extraRoots ?? [])
    .map((root) => root.trim())
    .filter((root) => root.length > 0);
  const projectRoots = projectRoot ? [projectRoot] : [];
  const roots = prefersExtraRoots(relativePath)
    ? [...extraRoots, ...projectRoots]
    : [...projectRoots, ...extraRoots];

  for (const root of roots) {
    const absolute = joinRoot(root, relativePath);
    if (absolute) return absolute;
  }
  return null;
}

function joinRoot(rootPath: string, relativePath: string): string | null {
  const root = rootPath.replaceAll("\\", "/").replace(/\/+$/, "");
  const rel = relativePath.replaceAll("\\", "/").replace(/^\.\//, "").replace(/^\/+/, "");
  if (!root || !rel) return null;
  const parts = rel.split("/").filter((part) => part.length > 0 && part !== ".");
  if (parts.some((part) => part === "..")) return null;
  return `${root}/${parts.join("/")}`;
}
