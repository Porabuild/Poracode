import { ContentSurface } from "@/renderer/components/common/ContentSurface";
import { useLingui } from "@lingui/react/macro";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import type { ProjectLocation } from "@/shared/contracts";
import {
  Children,
  cloneElement,
  isValidElement,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type ReactElement,
  type ReactNode,
} from "react";
import { Tooltip } from "@heroui/react";
import { WrapText } from "lucide-react";
import { Button } from "@/renderer/components/common/Button";
import {
  Streamdown,
  defaultRehypePlugins,
  defaultUrlTransform,
  type Components as StreamdownComponents,
  type UrlTransform,
} from "streamdown";
import remarkGfm from "remark-gfm";
import {
  resolveMarkdownImageUrl,
  rewriteMarkdownLocalImageUrls,
} from "@/shared/markdownLocalImages";
import { isChatVideoSource } from "@/shared/chatVideo";
import { chatFileLocalPath, isChatDownloadSource } from "@/shared/chatFile";
import { getProjectFsPath } from "@/shared/wsl";
import { useChatPaneActions } from "../../chatPaneActionsContext";
import { normalizeChatProjectPath } from "../../chatPathUtils";
import { ChatExternalLink } from "./ChatExternalLink";
import { shouldResolveChatLinkTitle } from "./chatLinkLabel";
import { CodeBlock } from "./CodeBlock";
import {
  alignDiagramBorders,
  diagramCellClass,
  isBoxDiagram,
  splitDiagramRuns,
} from "./diagramCells";
import { CopyTextButton } from "./CopyTextButton";
import { MarkdownImage } from "./MarkdownImage";
import { MarkdownFile } from "./MarkdownFile";
import { MarkdownVideo } from "./MarkdownVideo";
import { InlineFilePathChip } from "./InlineFilePathChip";
import { InlineFolderPathChip } from "./InlineFolderPathChip";
import { LC_SELECTOR_LANG, tryParseSelectorPayload } from "./SelectorBadge";
import { normalizeGfmTableSeparators, normalizeShortCodeFenceClosers } from "./ItemMarkdown";
import { normalizeHighlightLanguage } from "./languageDetect";
import { parseChatPathRef, parseProjectPathRef, type ProjectPathRef } from "./parseProjectPathRef";
import { normalizeWindowsDrivePath } from "@/shared/pathUtils";
import { chatRemarkMath, withChatMathRehype } from "@/renderer/markdown/mathPlugins";
import { splitStreamdownMarkdownBlocks } from "@/renderer/markdown/streamdownBlockSplitter";
import {
  STRONG_TEXT_RUN_COMPONENT,
  STRONG_TEXT_RUN_OPTIONS,
  remarkStrongTextRuns,
  rehypeRestoreStrongTextRuns,
  rehypeStrongTextRunComponents,
} from "@/renderer/markdown/strongTextRuns";
import { MarkdownStrong } from "./MarkdownStrong";
import { remarkAutolinkProjectPaths } from "./remarkAutolinkProjectPaths";
import { parsePathRefUrl } from "./markdownPathRefs";
import { isOrdinaryPlainProse } from "./ordinaryPlainProse";
import { MarkdownCodeFenceWrapSurface, useMarkdownCodeFenceWrap } from "./markdownCodeFenceWrap";
import { useHorizontalOverflow } from "./useHorizontalOverflow";

type RemarkPlugins = NonNullable<ComponentProps<typeof Streamdown>["remarkPlugins"]>;
type RehypePlugins = NonNullable<ComponentProps<typeof Streamdown>["rehypePlugins"]>;

// Streamdown bundles `rehype-harden`, which rewrites links whose href fails its
// allowlist into `<span>…[blocked]</span>`. During streaming, partial hrefs
// (e.g. `https://sent`) routinely trip it, producing a "[blocked]" flash on
// otherwise valid URLs. We control external opens through `MdAnchor` and gate
// file/folder hrefs there too, so harden is redundant here.
function buildRehypePlugins(): RehypePlugins {
  const plugins = Object.entries(defaultRehypePlugins)
    .filter(([key]) => key !== "harden")
    .flatMap(([key, plugin]): RehypePlugins[number][] => {
      // Streamdown checks the raw plugin by identity to preserve raw HTML
      // nodes. Guard pathological fragments while keeping its plugin intact.
      if (key === "raw") {
        return [
          guardRawHtmlNesting,
          plugin,
          [rehypeRestoreStrongTextRuns, STRONG_TEXT_RUN_OPTIONS],
        ];
      }
      if (key === "sanitize") {
        return [
          rehypeLocalImageUrls,
          allowLocalImageProtocol(plugin),
          rehypeFileOnlyLists,
          rehypeStandaloneVideoLinks,
          [rehypeStrongTextRunComponents, STRONG_TEXT_RUN_OPTIONS],
        ];
      }
      return [plugin];
    }) as RehypePlugins;
  return withChatMathRehype(plugins) as RehypePlugins;
}

// Parsing retains canonical paths only. Display custody lives in MarkdownImage,
// so every pane and streaming chunk can reuse this owner-independent pipeline.
const REHYPE_PLUGINS = buildRehypePlugins();

const MAX_RAW_HTML_NESTING = 1_000;
const RAW_HTML_TAG_RE = /<!--[^]*?-->|<![^>]*>|<\/?([A-Za-z][A-Za-z0-9:-]*)(?:\s[^<>]*?)?\/?>/g;
const RAW_HTML_VOID_ELEMENTS = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
]);

function guardRawHtmlNesting() {
  return (tree: MarkdownHastNode): void => {
    const pending = [tree];
    const state = { depth: 0 };
    while (pending.length > 0) {
      const node = pending.pop();
      if (!node) continue;
      if (node.type === "raw" && typeof node.value === "string") {
        if (scanRawHtmlNesting(node.value, state)) {
          replaceRawHtmlWithText(node);
          state.depth = 0;
        }
        continue;
      }
      if (node.children) {
        for (let index = node.children.length - 1; index >= 0; index--) {
          const child = node.children[index];
          if (child) pending.push(child);
        }
      }
    }
  };
}

function scanRawHtmlNesting(value: string, state: { depth: number }): boolean {
  RAW_HTML_TAG_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = RAW_HTML_TAG_RE.exec(value)) !== null) {
    const tagName = match[1]?.toLowerCase();
    if (!tagName) continue;
    if (value[match.index + 1] === "/") {
      state.depth = Math.max(0, state.depth - 1);
      continue;
    }
    if (value[match.index + match[0].length - 2] === "/") continue;
    if (RAW_HTML_VOID_ELEMENTS.has(tagName)) continue;
    state.depth += 1;
    if (state.depth > MAX_RAW_HTML_NESTING) return true;
  }
  return false;
}

interface ItemMarkdownInnerProps {
  text: string;
}

/**
 * Heavy markdown renderer (lazy-loaded). Uses Streamdown which handles
 * incomplete syntax during streaming (unclosed fences, half-formed links,
 * dangling bold/italic) and memoizes blocks internally so re-renders during
 * streaming only re-parse the trailing block.
 */
export default function ItemMarkdownInner({ text }: ItemMarkdownInnerProps) {
  const actions = useChatPaneActions();
  const rootNames = actions?.projectRootNames;
  const projectLocation = actions?.projectLocation;
  // Escape the React Compiler: the plugin tuple captures `rootNames`, which
  // the compiler conservatively re-creates each render. Streaming chats
  // re-render on every chunk, so anchor the array to `rootNames` identity.
  // Streamdown's outer memo compares data-* passthrough props but ignores
  // plugin identity, so an unchanged reply keeps blocks parsed under the
  // previous path context. The full serialized context stays in the parser
  // cache only; a small revision in the data attribute invalidates that memo
  // when the project location or the root names actually change, and Block
  // then sees the new remarkPlugins and reparses without resetting streaming
  // or block identity. Keeping paths and root names out of the DOM avoids
  // exposing worktree paths, remote ids and every root filename per message.
  // eslint-disable-next-line react-hooks/preserve-manual-memoization -- intentional escape hatch
  const { remarkPlugins, pathContextKey } = useMemo<{
    remarkPlugins: RemarkPlugins;
    pathContextKey: string;
  }>(() => {
    const cacheKey = JSON.stringify({
      projectLocation: projectLocation ?? null,
      rootNames: rootNames ? [...rootNames].sort() : null,
    });
    return {
      pathContextKey: cacheKey,
      remarkPlugins: [
        remarkGfm,
        chatRemarkMath,
        [
          remarkAutolinkProjectPaths,
          {
            cacheKey,
            parsePathRef: (token: string) => {
              const ref = parseChatPathRef(token, rootNames);
              if (ref || !projectLocation) return ref;
              const normalized = normalizeChatProjectPath(token, projectLocation);
              return normalized === token ? null : parseChatPathRef(normalized, rootNames);
            },
          },
        ],
        [remarkStrongTextRuns, STRONG_TEXT_RUN_OPTIONS],
      ],
    };
  }, [projectLocation, rootNames]);
  // Render-phase guarded update: bump only when the path context changes, so
  // unrelated actions and text updates keep the same DOM and selection.
  const [pathContextRevision, setPathContextRevision] = useState({
    key: pathContextKey,
    revision: 0,
  });
  if (pathContextRevision.key !== pathContextKey) {
    setPathContextRevision({
      key: pathContextKey,
      revision: pathContextRevision.revision + 1,
    });
  }
  const mediaLocation = actions?.mediaLocation ?? actions?.projectLocation;
  const projectRoot =
    actions?.markdownImageRoot ?? (mediaLocation ? getProjectFsPath(mediaLocation) : undefined);
  const extraRoots = actions?.markdownImageRoots;
  const formatTranscript = actions?.formatTranscriptMarkdown ?? identityMarkdown;
  const formattedText = formatTranscript(text);
  const ordinaryProse = isOrdinaryPlainProse(formattedText);
  // Eligible snapshots contain no whitespace except ASCII spaces. Trim only
  // their display, after classification, to match Streamdown at word boundaries.
  const markdownText = ordinaryProse
    ? formattedText.trimEnd()
    : rewriteMarkdownLocalImageUrls(
        normalizeIncompleteProjectLinkTail(
          normalizeGfmTableSeparators(normalizeShortCodeFenceClosers(formattedText)),
        ),
        {
          ...(projectRoot ? { projectRoot } : {}),
          ...(extraRoots?.length ? { extraRoots } : {}),
        },
      );
  return (
    <MarkdownCodeFenceWrapSurface className="lc-chat-markdown prose max-w-none text-[length:var(--lc-chat-font-size)] leading-snug text-foreground prose-headings:text-[length:var(--lc-chat-font-size)] prose-p:text-[length:var(--lc-chat-font-size)] prose-p:whitespace-pre-wrap prose-li:text-[length:var(--lc-chat-font-size)] prose-code:before:content-none prose-code:after:content-none prose-a:text-foreground prose-a:no-underline prose-a:text-[length:inherit] hover:prose-a:underline hover:prose-a:decoration-1 prose-a:underline-offset-2">
      {ordinaryProse ? (
        // Match Streamdown's single-paragraph wrapper, including its margin rules.
        <div
          data-markdown-path-context={pathContextRevision.revision}
          className="space-y-4 whitespace-normal [&>*:first-child]:mt-0 [&>*:last-child]:mb-0"
        >
          <p>{markdownText}</p>
        </div>
      ) : (
        <Streamdown
          data-markdown-path-context={pathContextRevision.revision}
          remarkPlugins={remarkPlugins}
          rehypePlugins={REHYPE_PLUGINS}
          components={MD_COMPONENTS}
          urlTransform={transformMarkdownUrl}
          parseIncompleteMarkdown
          parseMarkdownIntoBlocksFn={splitStreamdownMarkdownBlocks}
        >
          {markdownText}
        </Streamdown>
      )}
    </MarkdownCodeFenceWrapSurface>
  );
}

const MD_COMPONENTS: StreamdownComponents = {
  [STRONG_TEXT_RUN_COMPONENT]: MarkdownStrong,
  pre({ children }) {
    const codeChild = findCodeChild(children);
    const codeProps = codeChild?.props as { className?: string; children?: ReactNode } | undefined;
    const rawLang = extractRawLangFromClassName(codeProps?.className);
    if (rawLang === LC_SELECTOR_LANG) {
      const text = flattenMdChildren(codeProps?.children).replace(/\r?\n$/, "");
      if (tryParseSelectorPayload(text)) return null;
    }
    if (codeChild) {
      const language = normalizeHighlightLanguage(codeProps?.className);
      if (language) {
        const text = flattenMdChildren(codeProps?.children).replace(/\r?\n$/, "");
        return (
          <MdCodeBlockFrame text={text}>
            <CodeBlock text={text} lang={language} diagram />
          </MdCodeBlockFrame>
        );
      }
    }
    return (
      <MdCodeBlockFrame text={flattenMdChildren(children).replace(/\r?\n$/, "")}>
        <pre>{markCodeChildAsBlock(children)}</pre>
      </MdCodeBlockFrame>
    );
  },
  code({ className, children, ...rest }) {
    const isBlock =
      ("data-block" in rest && rest["data-block"] === "true") ||
      (typeof className === "string" && className.includes("language-"));
    return (
      <MdCode className={className ?? ""} isBlock={isBlock}>
        {children}
      </MdCode>
    );
  },
  a({ href, children, node }) {
    const standaloneVideo = Boolean(
      (node?.data as Record<PropertyKey, unknown> | undefined)?.[STANDALONE_VIDEO_LINK],
    );
    return (
      <MdAnchor href={href ?? ""} standaloneVideo={standaloneVideo}>
        {children}
      </MdAnchor>
    );
  },
  img(props) {
    return typeof props.src === "string" && isChatVideoSource(props.src) ? (
      <MarkdownVideo src={props.src} {...(props.alt ? { name: props.alt } : {})} />
    ) : (
      <MarkdownImage {...props} />
    );
  },
  video({ src, children, title }) {
    const source = Children.toArray(children).find(
      (child) => isValidElement<{ src?: unknown }>(child) && typeof child.props.src === "string",
    );
    const url =
      typeof src === "string"
        ? src
        : isValidElement<{ src: string }>(source)
          ? source.props.src
          : "";
    return url ? (
      <MarkdownVideo
        src={url}
        mimeType="video/*"
        {...(typeof title === "string" ? { name: title } : {})}
      />
    ) : null;
  },
  source: () => null,
  // Render a clean native table with HeroUI-themed styling. Override
  // Streamdown's default wrapper (which includes copy/download/fullscreen
  // controls) and replace its memoized sub-components with native HTML
  // elements so `<thead>`, `<tr>`, etc. compose correctly.
  table({ children }) {
    return (
      <ContentSurface className="not-prose my-4 min-w-0 max-w-full overflow-x-auto">
        <table className="w-full border-collapse text-[length:var(--lc-chat-font-size)] leading-snug">
          {children}
        </table>
      </ContentSurface>
    );
  },
  thead({ children }) {
    return <thead className="[&_th]:border-b [&_th]:border-foreground/10">{children}</thead>;
  },
  tbody({ children }) {
    return (
      <tbody className="[&_tr:not(:last-child)_td]:border-b [&_tr:not(:last-child)_td]:border-foreground/5">
        {children}
      </tbody>
    );
  },
  tr({ children }) {
    return <tr>{children}</tr>;
  },
  th({ children }) {
    return <th className="px-4 py-1 text-left font-medium text-muted">{children}</th>;
  },
  td({ children }) {
    return <td className="px-4 py-1 align-middle text-foreground">{children}</td>;
  },
};

const inlineCodeChipClass =
  "rounded border-0 bg-foreground/10 px-[0.35em] py-[0.1em] font-mono text-[0.875em] leading-none align-baseline text-foreground [overflow-wrap:anywhere]";
const chatCodeFenceClass =
  "lc-chat-code-fence not-prose relative my-2 min-w-0 max-w-full overflow-hidden font-mono text-[0.875em] leading-snug text-foreground";
const transformMarkdownUrl: UrlTransform = (url, key, node) => {
  const trimmed = url.trim();
  return (key === "src" && node.tagName === "img" && trimmed.startsWith("poracode-local://")) ||
    ((key === "src" || key === "href") &&
      isChatVideoSource(
        trimmed,
        node.tagName === "video" || node.tagName === "source" ? "video/*" : undefined,
      )) ||
    (key === "href" && isChatDownloadSource(trimmed))
    ? trimmed
    : defaultUrlTransform(url, key, node);
};

const STANDALONE_VIDEO_LINK = Symbol("standalone-video-link");

interface MarkdownHastNode {
  type?: string;
  value?: string;
  tagName?: string;
  properties?: Record<string, unknown>;
  children?: MarkdownHastNode[];
  data?: Record<PropertyKey, unknown>;
}

function meaningfulHastChildren(children: MarkdownHastNode[] | undefined): MarkdownHastNode[] {
  return (children ?? []).filter(
    (child) => !(child.type === "text" && !(child.value ?? "").trim()),
  );
}

/**
 * True only for a `<ul>` whose items are each exactly one standalone artifact
 * link (optionally wrapped in a single `<p>`). Mixed, nested, task, source or
 * prose lists keep ordinary bullets.
 */
function isFileOnlyMarkdownList(node: MarkdownHastNode | undefined): boolean {
  const singleArtifactAnchor = (children: MarkdownHastNode[] | undefined): boolean => {
    const parts = meaningfulHastChildren(children);
    if (parts.length !== 1) return false;
    const [part] = parts;
    if (part?.tagName === "a")
      return (
        typeof part.properties?.href === "string" && isChatDownloadSource(part.properties.href)
      );
    if (part?.tagName === "p") return singleArtifactAnchor(part.children);
    return false;
  };
  const items = meaningfulHastChildren(node?.children);
  return (
    items.length > 0 &&
    items.every((li) => li.tagName === "li" && singleArtifactAnchor(li.children))
  );
}

/**
 * Mark a top-level paragraph whose sole meaningful child is a markdown video
 * link so `MdAnchor` renders it as an embedded `<MarkdownVideo>`. Video links
 * used inline inside prose, lists, headings, quotes, or tables stay unmarked
 * and render as inline file badges (or external links for web URLs).
 */
function rehypeStandaloneVideoLinks() {
  return (tree: MarkdownHastNode) => {
    for (const child of tree.children ?? []) {
      if (child.tagName !== "p") continue;
      const parts = meaningfulHastChildren(child.children);
      if (parts.length !== 1) continue;
      const [only] = parts;
      const rawHref = only?.properties?.href;
      const href = typeof rawHref === "string" ? rawHref.trim() : "";
      if (only?.tagName === "a" && href && !parsePathRefUrl(href) && isChatVideoSource(href)) {
        (only.data ??= {})[STANDALONE_VIDEO_LINK] = true;
      }
    }
  };
}

function replaceRawHtmlWithText(node: MarkdownHastNode): void {
  node.type = "text";
  node.value = node.value ?? "";
  delete node.tagName;
  delete node.properties;
  delete node.children;
}

function rehypeLocalImageUrls() {
  return (tree: MarkdownHastNode) => {
    rewriteLocalImageUrls(tree);
  };
}

/** Marks artifact-only unordered lists so CSS can drop their bullets/indent. */
function rehypeFileOnlyLists() {
  return (tree: MarkdownHastNode) => {
    const pending = [tree];
    while (pending.length > 0) {
      const node = pending.pop();
      if (!node?.children) continue;
      if (node.tagName === "ul" && isFileOnlyMarkdownList(node)) {
        const props = (node.properties ??= {});
        const existing = props.className;
        const classes = [
          ...(Array.isArray(existing) ? existing : typeof existing === "string" ? [existing] : []),
          "poracode-chat-file-list",
        ];
        props.className = classes;
      }
      for (const child of node.children) pending.push(child);
    }
  };
}

function rewriteLocalImageUrls(node: MarkdownHastNode): void {
  const src = node.properties?.src;
  // Fallback for absolute paths that skip the pre-parse rewrite (e.g. HTML
  // <img>). Relative project paths need projectRoot and are handled only there.
  if (node.tagName === "img" && typeof src === "string") {
    const rewritten = resolveMarkdownImageUrl(src);
    if (rewritten) node.properties!.src = rewritten;
  }
  node.children?.forEach(rewriteLocalImageUrls);
}

function allowLocalImageProtocol(plugin: RehypePlugins[number]): RehypePlugins[number] {
  if (!Array.isArray(plugin)) return plugin;
  const [transformer, rawSchema] = plugin;
  const schema = rawSchema as {
    protocols?: Record<string, readonly string[] | null | undefined>;
    tagNames?: string[];
    attributes?: Record<string, unknown[]>;
  };
  const protocols = schema.protocols ?? {};
  return [
    transformer,
    {
      ...schema,
      tagNames: [...(schema.tagNames ?? []), "video", "source"],
      attributes: {
        ...schema.attributes,
        video: ["src", "title"],
        source: ["src", "type"],
      },
      protocols: {
        ...protocols,
        src: [...(protocols.src ?? []), "poracode-local", "file"],
        href: [...(protocols.href ?? []), "poracode-local", "file"],
      },
    },
  ] as RehypePlugins[number];
}

/**
 * A streaming fence keeps its choice while its source grows. A different card
 * that happens to reuse the same ordinal must start unwrapped again.
 */
function isSameCodeFence(chosen: string, text: string): boolean {
  return chosen === text || text.startsWith(chosen) || chosen.startsWith(text);
}

/**
 * Wraps a fenced code block with an always-visible wrap/copy toolbar pinned
 * over the top-right corner of the body, so the card reserves no header row.
 * Kept outside `CodeBlock` so command-output viewports (which reuse
 * `CodeBlock`) are not affected. Lines scroll horizontally by default; the
 * scroll viewport sits under the toolbar, so scrolling never moves the
 * controls or the page.
 */
function MdCodeBlockFrame({ text, children }: { text: string; children?: ReactNode }) {
  const { t } = useLingui();
  const wrapState = useMarkdownCodeFenceWrap();
  const defaultWrap = useSharedSettings((state) => state.codeWordWrap);
  const [wrapOverride, setWrapOverride] = useState<boolean | null>(null);
  const wrapped = wrapOverride ?? defaultWrap;
  const viewportRef = useRef<HTMLDivElement>(null);
  const surfaceRef = useRef<HTMLDivElement>(null);
  const restoredRef = useRef(false);
  // Only a body that actually scrolls is a focusable region; short unwrapped
  // fences stay out of the tab order and the landmark list.
  const scrollable = useHorizontalOverflow(viewportRef, !wrapped && text.length > 0);
  // A regrouped block remounts its fences. Restore each explicit override
  // before paint by matching the fence's rendered ordinal; the default case
  // skips the lookup entirely.
  useLayoutEffect(() => {
    if (restoredRef.current || !wrapState || wrapState.wrapped.size === 0 || text.length === 0)
      return;
    const ordinal = wrapState.ordinalFor(surfaceRef.current);
    if (ordinal === null) return;
    restoredRef.current = true;
    const chosen = wrapState.wrapped.get(ordinal);
    if (chosen !== undefined && isSameCodeFence(chosen.text, text)) setWrapOverride(chosen.wrapped);
  }, [wrapState, text]);
  if (text.length === 0) return <>{children}</>;
  const toggleWrapped = () => {
    const nextWrapped = !wrapped;
    const nextOverride = nextWrapped === defaultWrap ? null : nextWrapped;
    if (wrapState) {
      const ordinal = wrapState.ordinalFor(surfaceRef.current);
      if (ordinal !== null) {
        if (nextOverride !== null) {
          wrapState.wrapped.set(ordinal, { text, wrapped: nextOverride });
        } else {
          wrapState.wrapped.delete(ordinal);
        }
      }
    }
    if (nextWrapped && viewportRef.current) viewportRef.current.scrollLeft = 0;
    setWrapOverride(nextOverride);
  };
  return (
    <ContentSurface
      ref={surfaceRef}
      className={chatCodeFenceClass}
      data-wrap={wrapped ? "true" : "false"}
      data-diagram={isBoxDiagram(text) ? "true" : undefined}
    >
      <div className="lc-chat-code-fence-toolbar absolute top-0 right-0 z-[1] flex items-center rounded-bl-md p-[0.25em]">
        <Tooltip delay={300}>
          <Tooltip.Trigger tabIndex={-1} role="none">
            <Button
              variant="ghost"
              size="sm"
              isIconOnly
              aria-label={t`Wrap lines`}
              aria-pressed={wrapped}
              className={`size-6 min-w-6 [@media(pointer:coarse)]:size-11 [@media(pointer:coarse)]:min-w-11 ${
                wrapped ? "bg-default text-foreground" : "text-muted hover:text-foreground"
              }`}
              onClick={(event) => event.stopPropagation()}
              onPress={toggleWrapped}
            >
              <WrapText className="size-3.5" />
            </Button>
          </Tooltip.Trigger>
          <Tooltip.Content placement="top">{wrapped ? t`No wrap` : t`Wrap lines`}</Tooltip.Content>
        </Tooltip>
        <CopyTextButton
          text={text}
          label={t`Copy code`}
          className="[@media(pointer:coarse)]:size-11 [@media(pointer:coarse)]:min-w-11"
        />
      </div>
      {/* A focusable, natively scrollable region: Chromium scrolls it with the
          arrow keys, Page Up/Down, and Home/End without intercepting modified
          arrows or handling only one direction. */}
      <div
        ref={viewportRef}
        className="lc-chat-code-fence-viewport focus-visible:outline-1 focus-visible:outline-offset-[-1px] focus-visible:outline-focus"
        {...(!scrollable
          ? {}
          : {
              tabIndex: 0,
              role: "region",
              "aria-label": t`Scrollable code block`,
            })}
      >
        {children}
      </div>
    </ContentSurface>
  );
}

function renderDiagram(text: string): ReactNode {
  return splitDiagramRuns(alignDiagramBorders(text)).map((run, index) =>
    typeof run === "string" ? (
      run
    ) : (
      <span
        // Runs are positional and stateless.
        key={index}
        className={diagramCellClass(run)}
      >
        {run.text}
      </span>
    ),
  );
}

function MdCode(props: { className: string; isBlock?: boolean; children?: ReactNode }) {
  const actions = useChatPaneActions();
  const isBlock =
    props.isBlock || (typeof props.className === "string" && props.className.includes("language-"));
  const text = flattenMdChildren(props.children).replace(/\n$/, "");
  if (isBlock) {
    return (
      <code className={props.className || undefined}>
        {isBoxDiagram(text) ? renderDiagram(text) : props.children}
      </code>
    );
  }
  if (actions) {
    const ref = parseProjectPathRef(text, { rootNames: actions.projectRootNames });
    if (
      ref &&
      (actions.projectLocation || (ref.kind === "file" && actions.openProjectRelativePath))
    ) {
      return renderPathChip(ref, actions.projectLocation, actions);
    }
  }
  return <code className={inlineCodeChipClass}>{props.children}</code>;
}

/**
 * Tag the fenced-block `<code>` child with `data-block` so the `code` override
 * can distinguish fenced blocks (no language) from inline code, which never
 * passes through a `<pre>`.
 */
function markCodeChildAsBlock(children: ReactNode): ReactNode {
  return Children.map(children, (child) => {
    if (!isValidElement(child)) return child;
    return cloneElement(child as ReactElement<Record<string, unknown>>, { "data-block": "true" });
  });
}

function extractRawLangFromClassName(className: string | undefined): string | null {
  if (!className) return null;
  for (const token of className.split(/\s+/)) {
    if (token.startsWith("language-")) return token.slice("language-".length).toLowerCase();
    if (token.startsWith("lang-")) return token.slice("lang-".length).toLowerCase();
  }
  return null;
}

function findCodeChild(children: ReactNode): ReactElement | null {
  for (const child of Children.toArray(children)) {
    if (!isValidElement(child)) continue;
    const props = child.props as { className?: string; children?: ReactNode };
    if (child.type === "code" || typeof props.className === "string") {
      return child as ReactElement;
    }
    const nested = findCodeChild(props.children);
    if (nested) return nested;
  }
  return null;
}

function MdAnchor(props: { href: string; standaloneVideo?: boolean; children?: ReactNode }) {
  const actions = useChatPaneActions();
  const href = props.href?.trim() ?? "";
  if (!href) return <span>{props.children}</span>;
  const explicitPathRef = parsePathRefUrl(href);
  if (explicitPathRef) {
    if (actions && (actions.projectLocation || actions.openProjectRelativePath)) {
      return renderPathChip(explicitPathRef, actions.projectLocation, actions);
    }
    return <span>{props.children}</span>;
  }

  if (props.standaloneVideo) {
    return <MarkdownVideo src={href} name={flattenMdChildren(props.children)} />;
  }

  // A recognized local video link used inline in text with an owning pane
  // action, or a local artifact link, uses the inline file badge before the
  // project path/folder chip fallback gets a chance to claim it.
  if (
    (isChatVideoSource(href) && chatFileLocalPath(href) !== undefined) ||
    isChatDownloadSource(href)
  ) {
    if (
      isChatVideoSource(href) &&
      !(actions?.openProjectRelativePath || actions?.mediaLocation || actions?.projectLocation)
    ) {
      return <span>{props.children}</span>;
    }
    // The chip shows the real basename; the link label stays out of the name.
    return <MarkdownFile src={href} />;
  }

  if (/^(https?|mailto):/i.test(href)) {
    return (
      <ChatExternalLink
        href={href}
        resolveTitle={shouldResolveChatLinkTitle(flattenMdChildren(props.children), href)}
      >
        {props.children}
      </ChatExternalLink>
    );
  }
  if (actions?.projectLocation) {
    const projectLocation = actions.projectLocation;
    const ref = parseHrefProjectPathRef(href, projectLocation, actions.projectRootNames);
    if (ref?.kind === "folder") {
      const folderPath = normalizeChatProjectPath(ref.path, projectLocation);
      return (
        <button
          type="button"
          className="inline cursor-pointer rounded border-0 bg-foreground/10 px-[0.35em] py-[0.1em] font-mono text-[0.875em] leading-none align-baseline text-accent underline-offset-2 [overflow-wrap:anywhere] hover:bg-foreground/15 hover:underline"
          onClick={() => actions.revealProjectFolderInTree?.(folderPath)}
        >
          {props.children}
        </button>
      );
    }
    if (ref?.kind === "file") {
      return (
        <button
          type="button"
          className="inline cursor-pointer rounded border-0 bg-foreground/10 px-[0.35em] py-[0.1em] font-mono text-[0.875em] leading-none align-baseline text-accent underline-offset-2 [overflow-wrap:anywhere] hover:bg-foreground/15 hover:underline"
          onClick={() => {
            void actions
              .openProjectRelativePath?.(
                normalizeChatProjectPath(ref.path, projectLocation),
                ref.line,
              )
              ?.catch(() => {});
          }}
        >
          {props.children}
        </button>
      );
    }
  }
  // Without a project, a relative path link has nothing to open; keep its label.
  if (
    href.startsWith("/") ||
    href.startsWith("file:") ||
    (!actions?.projectLocation && parseProjectPathRef(href))
  ) {
    return <span>{props.children}</span>;
  }
  return (
    <a href={href} target="_blank" rel="noreferrer noopener">
      {props.children}
    </a>
  );
}

function normalizeIncompleteProjectLinkTail(text: string): string {
  return text.replace(/\[([^\]\n]+)\]\((?:\/|file:[^\s)]*)?$/u, "$1");
}

function parseHrefProjectPathRef(
  href: string,
  projectLocation: ProjectLocation,
  rootNames: ReadonlySet<string> | undefined,
): ProjectPathRef | null {
  const direct = parseProjectPathRef(href, { rootNames });
  if (direct) return direct;

  const normalized = normalizeChatProjectPath(href, projectLocation);
  if (normalized === href) return null;
  return parseProjectPathRef(normalized, { rootNames });
}

function renderPathChip(
  ref: ProjectPathRef,
  projectLocation: ProjectLocation | undefined,
  actions: NonNullable<ReturnType<typeof useChatPaneActions>>,
) {
  const normalized = projectLocation
    ? normalizeChatProjectPath(ref.path, projectLocation)
    : normalizeWindowsDrivePath(ref.path);
  if (ref.kind === "file") {
    return (
      <InlineFilePathChip
        path={normalized}
        line={ref.line}
        endLine={ref.endLine}
        onOpen={actions.openProjectRelativePath}
      />
    );
  }
  return (
    <InlineFolderPathChip
      path={normalized}
      onRevealInTree={actions.revealProjectFolderInTree}
      onShowInExplorer={actions.showProjectEntryInExplorer}
    />
  );
}

function flattenMdChildren(node: ReactNode): string {
  if (node == null) return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(flattenMdChildren).join("");
  if (isValidElement(node)) {
    const p = node.props as { children?: ReactNode };
    return flattenMdChildren(p.children);
  }
  return "";
}

/** No provider rewrite: transcript markdown renders exactly as recorded. */
function identityMarkdown(text: string): string {
  return text;
}
