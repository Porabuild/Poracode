import { logAdapterDebug } from "../../diagnostics";
import { json } from "../helpers";
import type {
  CommandListOutput,
  ConfigGetOutput,
  ExperimentalFlagGetOutput,
  FormListOutput,
  MigrationV1StatusOutput,
} from "@opencode/client";
import type { RouteArgs } from "../context";

/** Empty-catalog fallbacks, config/form/migration stubs. Chained last. */
export async function handleFallbackRoutes({
  ctx,
  url,
  method,
  path,
}: RouteArgs): Promise<Response | undefined> {
  const { input, sessions, requestLocation } = ctx;
  // OpenCode's goal reviewer is absent. Host-native goals use the Poracode plugin.
  if (method === "POST" && path === "/api/rpc/opencode.goal/get") return json({ output: null });

  if (path === "/api/command" && method === "GET") {
    const providerID =
      ctx.activeProviderID ??
      [...sessions.values()].reverse().find((session) => session.providerID)?.providerID ??
      ctx.defaultModel?.providerID;
    if (!providerID)
      return json({
        location: requestLocation(url),
        data: [],
      } satisfies CommandListOutput);
    try {
      const commands = await input.client.agentSlashCommands(providerID);
      const data: CommandListOutput["data"] = commands.commands.map((command) => ({
        name: command.id,
        ...(command.description ? { description: command.description } : {}),
      }));
      return json({ location: requestLocation(url), data });
    } catch {
      return json({
        location: requestLocation(url),
        data: [],
      } satisfies CommandListOutput);
    }
  }
  if (/\/api\/(file\/find|vcs|worktree|command|skill|mcp|reference|shell)/u.test(path)) {
    return json({ location: requestLocation(url), data: [] });
  }
  // The TUI syncs flags per location. Unlisted server experiments are off.
  if (path === "/api/experimental/flag" && method === "GET")
    return json({ location: requestLocation(url), data: {} } satisfies ExperimentalFlagGetOutput);
  // Poracode tasks are shells. There are no separate OpenCode jobs.
  if (path === "/api/experimental/job" && method === "GET") return json({ data: [] });
  if (path === "/api/config" && method === "GET") {
    // last-model.json (shared with `poracode -p`) is the TUI default; the
    // TUI's own recent list still drives the picker's Recent section. The
    // default is a convenience: a failing resolution must never 500 the
    // route or the vendored location sync would surface an error screen.
    const selection = await ctx.resolveDefaultSelection().catch(async (error: unknown) => {
      if (ctx.debug)
        await logAdapterDebug(ctx.input.bootstrap.home, {
          source: "config.default-failed",
          error: error instanceof Error ? error.message : String(error),
        });
      return undefined;
    });
    const output: ConfigGetOutput = selection
      ? ([{ type: "document", info: { model: selection } }] as ConfigGetOutput)
      : [];
    return json(output);
  }
  if (path === "/api/form" && method === "GET") {
    const output: FormListOutput = {
      location: requestLocation(url),
      data: [],
    };
    return json(output);
  }
  if (path === "/api/experimental/migration/v1" && method === "GET") {
    const output: MigrationV1StatusOutput = { status: "completed" };
    return json(output);
  }
  return undefined;
}
