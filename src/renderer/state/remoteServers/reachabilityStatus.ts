import type { Project } from "@/shared/contracts";
import type { RemoteServerStatus } from "./types";

export function isRemoteProjectStatusUnreachable(
  project: Pick<Project, "remoteServerId">,
  status: RemoteServerStatus | undefined,
): boolean {
  return !!project.remoteServerId && status !== "online" && status !== "error";
}
