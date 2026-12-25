import { describe, expect, it } from "vitest";
import type { Project } from "@/shared/contracts";
import { NATIVE_AGENT_REGISTRY_ENTRIES } from "./agentRegistryNative";

const projects = {
  windows: { location: { kind: "windows", path: "C:\\qa" } },
  wsl: { location: { kind: "wsl", distro: "Ubuntu", linuxPath: "/qa", uncPath: "" } },
  // A paired host whose platform is not known yet is treated as Linux.
  linux: { location: { kind: "posix", path: "/qa" }, remoteServerId: "unknown" },
} as unknown as Record<string, Project>;

const commands = NATIVE_AGENT_REGISTRY_ENTRIES.flatMap((entry) =>
  Object.entries(projects).flatMap(([platform, project]) => {
    const command = entry.installCommand?.(project);
    return command ? [{ id: entry.id, platform, command }] : [];
  }),
);

describe("native agent install commands", () => {
  it("covers every platform", () => {
    expect(new Set(commands.map((entry) => entry.platform))).toEqual(
      new Set(["windows", "wsl", "linux"]),
    );
  });

  // The install overlay closes on success, taking the explanation with it.
  it.each(commands)("fails when no installer is available: $id on $platform", (entry) => {
    const [, ...afterMessages] = entry.command.split("then refresh detected agents.");
    for (const rest of afterMessages) {
      expect(rest).toMatch(
        entry.platform === "windows"
          ? /^'; cmd \/c exit 1( \}|$)/u
          : /^\\n'( && false| >&2; false); fi/u,
      );
    }
  });
});
