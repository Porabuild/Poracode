import { describe, expect, it } from "vitest";
import {
  agentEnvForLocation,
  agentEnvForStatus,
  agentEnvKey,
  localMachineKey,
  machineKey,
  machineKeyForLocation,
  machineKeySchema,
  parseMachineKey,
  type MachineRef,
} from "./machines";

describe("machineKey", () => {
  const cases: [MachineRef, string][] = [
    [{ host: "local", env: { kind: "native" } }, "local"],
    [{ host: "local", env: { kind: "wsl", distro: "Ubuntu" } }, "local/wsl:Ubuntu"],
    [{ host: "remote", desktopId: "desk-1", env: { kind: "native" } }, "remote:desk-1"],
    [
      { host: "remote", desktopId: "desk-1", env: { kind: "wsl", distro: "Debian" } },
      "remote:desk-1/wsl:Debian",
    ],
  ];

  it.each(cases)("round-trips %j", (ref, key) => {
    expect(machineKey(ref)).toBe(key);
    expect(parseMachineKey(key)).toEqual(ref);
    expect(machineKeySchema.safeParse(key).success).toBe(true);
  });

  describe("agentEnvKey", () => {
    describe("keeps the historical env-key strings", () => {
      it('kind "native"', () => {
        expect(agentEnvKey({ kind: "native" })).toBe("native");
      });

      it('kind "wsl", distro "Ubuntu"', () => {
        expect(agentEnvKey({ kind: "wsl", distro: "Ubuntu" })).toBe("wsl:Ubuntu");
      });
    });
  });

  it("rejects malformed keys", () => {
    for (const key of ["", "remote:", "local/wsl:", "desktop:x", "wsl:Ubuntu"]) {
      expect(parseMachineKey(key)).toBeUndefined();
      expect(machineKeySchema.safeParse(key).success).toBe(false);
    }
  });

  describe("parseMachineKey", () => {
    // splits on the last /wsl: marker.
    it("a remote host with two WSL markers", () => {
      expect(parseMachineKey("remote:a/wsl:b/wsl:Ubuntu")).toEqual({
        host: "remote",
        desktopId: "a/wsl:b",
        env: { kind: "wsl", distro: "Ubuntu" },
      });
    });
  });
});

describe("env derivation", () => {
  describe("agentEnvForStatus", () => {
    describe("maps statuses to envs (windows and posix are host-native)", () => {
      it('envKind "windows"', () => {
        expect(agentEnvForStatus({ envKind: "windows" })).toEqual({ kind: "native" });
      });

      it('envKind "posix"', () => {
        expect(agentEnvForStatus({ envKind: "posix" })).toEqual({ kind: "native" });
      });

      it('envKind "wsl", envDistro "Ubuntu"', () => {
        expect(agentEnvForStatus({ envKind: "wsl", envDistro: "Ubuntu" })).toEqual({
          kind: "wsl",
          distro: "Ubuntu",
        });
      });

      it('envKind "wsl"', () => {
        expect(agentEnvForStatus({ envKind: "wsl" })).toEqual({ kind: "native" });
      });
    });
  });

  // maps locations to machine keys, honoring remote hosts.
  describe("agentEnvForLocation", () => {
    it('kind "windows"', () => {
      expect(agentEnvForLocation({ kind: "windows" })).toEqual({ kind: "native" });
    });
  });

  describe("machineKeyForLocation", () => {
    it('kind "windows", remoteServerId undefined', () => {
      expect(machineKeyForLocation({ kind: "windows", remoteServerId: undefined })).toBe("local");
    });

    it('kind "wsl", distro "Ubuntu"', () => {
      expect(machineKeyForLocation({ kind: "wsl", distro: "Ubuntu" })).toBe("local/wsl:Ubuntu");
    });

    it('kind "posix", remoteServerId "desk-9"', () => {
      expect(machineKeyForLocation({ kind: "posix", remoteServerId: "desk-9" })).toBe(
        "remote:desk-9",
      );
    });
  });

  describe("localMachineKey", () => {
    it('kind "wsl", distro "Ubuntu"', () => {
      expect(localMachineKey({ kind: "wsl", distro: "Ubuntu" })).toBe("local/wsl:Ubuntu");
    });
  });
});
