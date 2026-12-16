import { runNativeCommand } from "@/shared/native/runNativeCommand";
import { isIP } from "node:net";
import { stripAnsi } from "@/shared/ansi";
import type { McpServer } from "@/shared/contracts";
import { createMcpLinkMetadataResolvers } from "./mcpLinkMetadata";
import { jiraIssueKey, type LinkMetadata } from "./linkMetadataShared";

export type { LinkMetadata } from "./linkMetadataShared";
export type LinkMetadataResolverKind = "browser" | "cli" | "mcp" | "plugin";

export interface LinkMetadataResolver {
  kind: LinkMetadataResolverKind;
  canResolve(url: string): boolean;
  resolve(url: string): Promise<LinkMetadata>;
}

export interface LinkMetadataResolutionOptions {
  mcpServers?: readonly McpServer[];
  pluginServers?: readonly McpServer[];
  resolvers?: readonly LinkMetadataResolver[];
}

const REQUEST_TIMEOUT_MS = 5_000;
const MAX_JIRA_OUTPUT_BYTES = 256 * 1024;

export type NativeLinkPreviewFetch = (url: string) => Promise<string>;

const nativeLinkPreviewFetchBindings: Array<{
  readonly id: symbol;
  readonly fetch: NativeLinkPreviewFetch;
}> = [];

/** Bind the supervisor's native public-HTML transport for chat link previews. */
export function bindNativeLinkPreview(fetch: NativeLinkPreviewFetch): () => void {
  const binding = { id: Symbol("native-link-preview"), fetch };
  nativeLinkPreviewFetchBindings.push(binding);
  return () => {
    const index = nativeLinkPreviewFetchBindings.findIndex((entry) => entry.id === binding.id);
    if (index >= 0) nativeLinkPreviewFetchBindings.splice(index, 1);
  };
}

export async function resolveLinkMetadata(
  value: string,
  options: LinkMetadataResolutionOptions = {},
): Promise<LinkMetadata> {
  const resolvers = options.resolvers ?? [
    {
      kind: "browser" as const,
      canResolve: (url: string) => /^https?:\/\//iu.test(url),
      resolve: resolveBrowserMetadata,
    },
    {
      kind: "cli" as const,
      canResolve: (url: string) => jiraIssueKey(url) !== null,
      resolve: (url) => readJiraMetadata(url, jiraIssueKey(url)!),
    },
    ...createMcpLinkMetadataResolvers(options.mcpServers ?? [], "mcp"),
    ...createMcpLinkMetadataResolvers(options.pluginServers ?? [], "plugin"),
  ];
  for (const resolver of resolvers) {
    if (!resolver.canResolve(value)) continue;
    try {
      const metadata = await resolver.resolve(value);
      if ((metadata.title?.trim().length ?? 0) >= 5 || metadata.description) return metadata;
    } catch {}
  }
  return { title: null, description: null };
}

async function resolveBrowserMetadata(value: string): Promise<LinkMetadata> {
  try {
    return parseLinkMetadata(await fetchPublicHtml(value));
  } catch {
    return { title: null, description: null };
  }
}

export function parseJiraCliOutput(output: string, value: string): LinkMetadata {
  const normalized = stripAnsi(output);
  const canonical = /View this issue on Jira:\s*(https:\/\/\S+)/u.exec(normalized)?.[1];
  const expected = new URL(value);
  if (!canonical || new URL(canonical).host !== expected.host) {
    return { title: null, description: null };
  }
  const title = /^\s*#\s+(.+)$/mu.exec(normalized)?.[1];
  const description =
    /-+\s*Description\s*-+\s*\n([\s\S]*?)(?:\n\s*-+\s*(?:Linked Issues|Sources)\s*-+|$)/u.exec(
      normalized,
    )?.[1];
  return {
    title: cleanText(title, 240),
    description: cleanText(description, 600),
  };
}

async function readJiraMetadata(value: string, key: string): Promise<LinkMetadata> {
  const { stdout } = await runNativeCommand("jira", ["issue", "view", key, "--plain"], {
    timeout: REQUEST_TIMEOUT_MS,
    maxBuffer: MAX_JIRA_OUTPUT_BYTES,
  });
  return parseJiraCliOutput(stdout, value);
}

export function parseLinkMetadata(html: string): LinkMetadata {
  const meta = readMetaContent(html);
  const title = html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/iu)?.[1];
  return {
    title: cleanText(meta.get("og:title") ?? title, 240),
    description: cleanText(meta.get("og:description") ?? meta.get("description"), 600),
  };
}

async function fetchPublicHtml(value: string): Promise<string> {
  const url = new URL(value);
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.port ||
    isIP(url.hostname) !== 0 ||
    url.hostname.startsWith("[")
  ) {
    throw new Error("Unsupported link metadata URL.");
  }
  const fetch = nativeLinkPreviewFetchBindings.at(-1)?.fetch;
  if (!fetch) throw new Error("Native link preview transport is unavailable.");
  return fetch(url.href);
}

function readMetaContent(html: string): ReadonlyMap<string, string> {
  const values = new Map<string, string>();
  for (const match of html.matchAll(/<meta\b[^>]*>/giu)) {
    const attributes = new Map<string, string>();
    for (const attribute of match[0].matchAll(
      /([:\w-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/giu,
    )) {
      attributes.set(
        attribute[1]!.toLowerCase(),
        attribute[2] ?? attribute[3] ?? attribute[4] ?? "",
      );
    }
    const key = (attributes.get("property") ?? attributes.get("name"))?.toLowerCase();
    const content = attributes.get("content");
    if (key && content && !values.has(key)) values.set(key, content);
  }
  return values;
}

function cleanText(value: string | undefined, maxLength: number): string | null {
  if (!value) return null;
  const cleaned = decodeEntities(value).replace(/\s+/gu, " ").trim();
  if (!cleaned) return null;
  return cleaned.length <= maxLength ? cleaned : `${cleaned.slice(0, maxLength - 1).trimEnd()}…`;
}

function decodeEntities(value: string): string {
  const named: Record<string, string> = {
    amp: "&",
    apos: "'",
    gt: ">",
    hellip: "…",
    lt: "<",
    mdash: "—",
    nbsp: " ",
    ndash: "–",
    quot: '"',
  };
  return value.replace(/&(#x[\da-f]+|#\d+|[a-z]+);/giu, (entity, code: string) => {
    if (code.startsWith("#")) {
      const hex = code[1]?.toLowerCase() === "x";
      const point = Number.parseInt(code.slice(hex ? 2 : 1), hex ? 16 : 10);
      return Number.isFinite(point) && point > 0 && point <= 0x10ffff
        ? String.fromCodePoint(point)
        : entity;
    }
    return named[code.toLowerCase()] ?? entity;
  });
}
