import type { ProjectLocation } from "@/shared/contracts";

/** CWD to pass into an agent session (the agent's working directory). */
export function resolveSessionCwd(location: ProjectLocation): string {
  switch (location.kind) {
    case "windows":
      return location.path;
    case "wsl":
      return location.linuxPath;
    case "posix":
      return location.path;
  }
}
