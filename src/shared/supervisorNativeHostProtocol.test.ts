import { describe, expect, it } from "vitest";
import {
  availableWindowsShellsSchema,
  nativeSkillFileSchema,
  nativeSkillRootPageSchema,
  nativeWorkflowValidationResultSchema,
  parseSupervisorNativeHostRequest,
  wslHostAccessSchema,
} from "./supervisorNativeHostProtocol";

describe("supervisor native host protocol", () => {
  it("separates remote artwork from size-bounded contained files", () => {
    const parse = (payload: unknown) =>
      parseSupervisorNativeHostRequest({
        kind: "supervisor-native-host-request",
        version: 1,
        id: "b8ebd443-2064-4d5e-9c77-d6507e5f7794",
        operation: "plugins.artwork",
        payload,
      });
    const file = { root: "/package", path: "manifest.json", maxBytes: 10 * 1024 * 1024 };
    const remote = { url: "https://example.org/icon.png" };
    expect(parse(file)?.payload).toEqual(file);
    expect(parse(remote)?.payload).toEqual(remote);
    expect(parse({ ...file, ...remote })).toBeNull();
    expect(parse({ ...file, maxBytes: file.maxBytes + 1 })).toBeNull();
    expect(parse({ ...remote, maxBytes: 1 })).toBeNull();
  });

  it("accepts bounded private skill root pages and file reads", () => {
    const base = {
      kind: "supervisor-native-host-request",
      version: 1,
      id: "b8ebd443-2064-4d5e-9c77-d6507e5f7794",
    };
    expect(
      parseSupervisorNativeHostRequest({
        ...base,
        operation: "skills.scanRootPage",
        payload: { root: "/home/alice/.claude/skills", offset: 64 },
      })?.operation,
    ).toBe("skills.scanRootPage");
    expect(
      parseSupervisorNativeHostRequest({
        ...base,
        operation: "skills.readSkillFile",
        payload: { root: "/home/alice/.claude/skills", folderName: "review" },
      })?.operation,
    ).toBe("skills.readSkillFile");
    expect(() =>
      nativeSkillRootPageSchema.parse({
        entries: Array.from({ length: 65 }, () => ({
          name: "review",
          directory: true,
          symlink: false,
        })),
        next_offset: null,
      }),
    ).toThrow(/expected array to have <=64 items/);
    expect(nativeSkillFileSchema.parse({ state: "missing" })).toEqual({ state: "missing" });
  });

  it("accepts the Windows shell catalog operation", () => {
    expect(
      parseSupervisorNativeHostRequest({
        kind: "supervisor-native-host-request",
        version: 1,
        id: "b8ebd443-2064-4d5e-9c77-d6507e5f7794",
        operation: "windows.listAvailableShells",
        payload: {},
      })?.operation,
    ).toBe("windows.listAvailableShells");
  });

  it("accepts WSL host-access probe requests with their distro name", () => {
    expect(
      parseSupervisorNativeHostRequest({
        kind: "supervisor-native-host-request",
        version: 1,
        id: "b8ebd443-2064-4d5e-9c77-d6507e5f7794",
        operation: "wsl.probeHostAccess",
        payload: { distro: "Ubuntu" },
      })?.payload,
    ).toEqual({ distro: "Ubuntu" });
    expect(
      parseSupervisorNativeHostRequest({
        kind: "supervisor-native-host-request",
        version: 1,
        id: "b8ebd443-2064-4d5e-9c77-d6507e5f7794",
        operation: "wsl.probeHostAccess",
        payload: {},
      }),
    ).toBeNull();
  });

  it("accepts bounded native workflow DAG validation requests", () => {
    expect(
      parseSupervisorNativeHostRequest({
        kind: "supervisor-native-host-request",
        version: 1,
        id: "b8ebd443-2064-4d5e-9c77-d6507e5f7794",
        operation: "workflow.validate",
        payload: {
          stages: [
            { id: "build", depends_on: [], write_scope: ["src/build"] },
            { id: "test", depends_on: ["build"], write_scope: ["test"] },
          ],
          retryModes: ["startup", "startup"],
        },
      })?.operation,
    ).toBe("workflow.validate");
    expect(
      parseSupervisorNativeHostRequest({
        kind: "supervisor-native-host-request",
        version: 1,
        id: "b8ebd443-2064-4d5e-9c77-d6507e5f7794",
        operation: "workflow.validate",
        payload: { stages: [], retryModes: [] },
      }),
    ).not.toBeNull(); // The native validator owns workflow-level cardinality errors.
    expect(nativeWorkflowValidationResultSchema.parse({ valid: true })).toEqual({ valid: true });
  });

  it("validates native shell catalog records", () => {
    expect(
      availableWindowsShellsSchema.parse([
        { path: "C:\\PowerShell\\7\\pwsh.exe", kind: "pwsh", version: "7.6.0" },
        { path: "C:\\Windows\\System32\\cmd.exe", kind: "cmd" },
      ]),
    ).toHaveLength(2);
    expect(() => availableWindowsShellsSchema.parse([{ path: "", kind: "pwsh" }])).toThrow(
      /expected string to have >=1 characters/,
    );
  });

  it("validates native WSL host-access results", () => {
    expect(wslHostAccessSchema.parse({ kind: "loopback" })).toEqual({ kind: "loopback" });
    expect(wslHostAccessSchema.parse({ kind: "gateway", ip: "172.20.144.1" })).toEqual({
      kind: "gateway",
      ip: "172.20.144.1",
    });
    expect(() => wslHostAccessSchema.parse({ kind: "gateway", ip: "999.1.1.1" })).toThrow(
      /Invalid input/,
    );
  });
});
