import type { Project } from "@/shared/contracts";
import { HOME_PROJECT_ID } from "@/shared/homeScope";
import { homeScopeLocation } from "@/shared/homeScopeLocation";

import { getAsyncDatabaseWrites } from "@/host/db/asyncWrites";
import { notifyProjectThreadDataChanged } from "@/host/db/projectThreadChanges";

export async function ensureHomeProjectRow(publishCreated?: () => void): Promise<Project> {
  const writer = getAsyncDatabaseWrites();
  if (!writer?.required) throw new Error("Home requires the managed native writer.");
  const { project, created } = await writer.executeOp<{ project: Project; created: boolean }>(
    "ensure_home_project",
    { ...homeScopeLocation() },
  );
  if (getAsyncDatabaseWrites() !== writer || project?.id !== HOME_PROJECT_ID)
    throw new Error("Home project ownership changed during creation.");
  if (created) {
    notifyProjectThreadDataChanged();
    publishCreated?.();
  }
  return project;
}
