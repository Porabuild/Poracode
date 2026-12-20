import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { isAbsolute } from "node:path";
import type { ResolvedMcpServer } from "@/shared/contracts";
import { readMcpAppResourceContent } from "@/shared/mcpAppResources";
import {
  mcpBridgeToolName,
  registerMcpBridgeTools,
  type BridgeTool,
  type BridgeToolResult,
} from "../../mcp/toolBridge";

/** Public Pi extension API subset; parameter schemas are JSON Schema objects. */
export interface PiMcpExtensionApi {
  on(event: "session_shutdown", handler: (event: { reason: string }) => void | Promise<void>): void;
  registerTool(tool: {
    name: string;
    label: string;
    description: string;
    parameters: BridgeTool["inputSchema"];
    execute(id: string, input: Record<string, unknown>, signal?: AbortSignal): Promise<unknown>;
  }): void;
}

export function piMcpToolResult(result: BridgeToolResult) {
  if (result.isError) {
    throw new Error(
      result.content
        .filter((entry) => entry.type === "text")
        .map((entry) => entry.text)
        .join("\n") || "MCP tool failed",
    );
  }
  const content = result.content
    .filter((entry) => entry.type !== "resource" || !readMcpAppResourceContent(entry.resource))
    .map((entry) =>
      entry.type === "text" || entry.type === "image"
        ? entry
        : { type: "text" as const, text: JSON.stringify(entry) },
    );
  if (result.structuredContent)
    content.push({ type: "text", text: JSON.stringify(result.structuredContent) });
  return { content, details: result };
}

export function registerPiMcpTools(pi: PiMcpExtensionApi, servers: readonly ResolvedMcpServer[]) {
  return registerMcpBridgeTools(servers, {
    clientName: "poracode-pi",
    appResources: true,
    register(server, tool, call) {
      pi.registerTool({
        name: mcpBridgeToolName(server.name, tool.name),
        label: `${server.name}: ${tool.title ?? tool.name}`,
        description: tool.description ?? tool.name,
        parameters: tool.inputSchema,
        execute: async (_id, input, signal) => piMcpToolResult(await call(input, signal)),
      });
    },
    onError: (server) => console.error(`Poracode could not connect MCP server ${server.name}.`),
  });
}

type PiMcpConfig = { version: number; servers: ResolvedMcpServer[] };
const reloadConfigKey = Symbol.for("poracode.pi.mcp.reload");
const maxConfigFileBytes = 4 * 1024 * 1024;

function readPiMcpConfigFile(path: string): string {
  if (!isAbsolute(path)) throw new Error("Invalid configuration file");
  const before = lstatSync(path);
  if (!before.isFile() || before.size > maxConfigFileBytes)
    throw new Error("Invalid configuration file");
  const fd = openSync(
    path,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
  );
  try {
    const opened = fstatSync(fd);
    const current = lstatSync(path);
    if (
      !opened.isFile() ||
      !current.isFile() ||
      opened.dev !== before.dev ||
      opened.ino !== before.ino ||
      opened.dev !== current.dev ||
      opened.ino !== current.ino ||
      opened.size > maxConfigFileBytes
    ) {
      throw new Error("Invalid configuration file");
    }
    const buffer = Buffer.allocUnsafe(opened.size + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const count = readSync(fd, buffer, offset, buffer.length - offset, null);
      if (count === 0) break;
      offset += count;
    }
    if (offset !== opened.size) throw new Error("Invalid configuration file");
    return buffer.toString("utf8", 0, offset);
  } finally {
    closeSync(fd);
  }
}

export default async function poracodeMcpExtension(pi: PiMcpExtensionApi): Promise<void> {
  const inline = process.env.PORACODE_PI_MCP;
  const file = process.env.PORACODE_PI_MCP_FILE;
  delete process.env.PORACODE_PI_MCP;
  delete process.env.PORACODE_PI_MCP_FILE;
  const reloadConfig = Reflect.get(globalThis, reloadConfigKey) as PiMcpConfig | undefined;
  Reflect.deleteProperty(globalThis, reloadConfigKey);
  if (file === undefined && !inline && !reloadConfig) return;
  let config: PiMcpConfig;
  try {
    const encoded = file === undefined ? inline || undefined : readPiMcpConfigFile(file);
    if (encoded !== undefined) {
      config = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as PiMcpConfig;
    } else if (reloadConfig) {
      config = reloadConfig;
    } else {
      throw new Error("Invalid configuration file");
    }
  } catch {
    throw new Error("Invalid Poracode MCP launch configuration");
  }
  if (config.version !== 1) throw new Error("Unsupported Poracode MCP launch configuration");
  const close = await registerPiMcpTools(pi, config.servers);
  pi.on("session_shutdown", ({ reason }) => {
    // Native session switches retain the extension host; /reload recreates the extension.
    if (reason === "quit") {
      Reflect.deleteProperty(globalThis, reloadConfigKey);
      return close();
    }
    if (reason === "reload") {
      return close().then(() => {
        Reflect.set(globalThis, reloadConfigKey, config);
      });
    }
    return undefined;
  });
}
