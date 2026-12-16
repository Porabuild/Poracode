import {
  readLegacyShellCatalog,
  readLegacyThreadCatalog,
} from "@/host/db/legacyCatalogReads.testFixtures";
import type { RemoteShellSnapshot, RemoteThreadListPage } from "@/shared/remote";
import { RemoteHttpError } from "../auth";
import { projectShellSnapshot, projectThreadListPage } from "./snapshots";
export function buildShellSnapshot(
  ctx: Parameters<typeof projectShellSnapshot>[0],
  options: { threadListLimit?: number } = {},
): RemoteShellSnapshot {
  return projectShellSnapshot(ctx, readLegacyShellCatalog(options), options, ctx.seq, true);
}

export function buildThreadListPage(
  ctx: Parameters<typeof projectShellSnapshot>[0],
  input: { cursor?: string; limit: number },
): RemoteThreadListPage {
  let data;
  try {
    data = readLegacyThreadCatalog(input);
  } catch {
    throw new RemoteHttpError(
      "invalid_thread_cursor",
      "The thread list cursor is not recognized by this host.",
      400,
    );
  }
  return projectThreadListPage(ctx, data);
}
