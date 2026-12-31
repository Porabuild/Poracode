import { describe, expect, it } from "vitest";
import {
  experimentalRuntimeSchema,
  pendingFrontendRestart,
  type ExperimentalRuntime,
} from "./experimentalRuntime";
import {
  bloodFrontendCandidateTargets,
  bloodFrontendCommandSchema,
  bloodFrontendHelloSchema,
  bloodFrontendManifestSchema,
  bloodFrontendReadyMessageSchema,
  isCompatibleBloodFrontendHello,
} from "./bloodFrontend";

function baseRuntime(overrides: Partial<ExperimentalRuntime> = {}): ExperimentalRuntime {
  return {
    requestedBackend: "rust",
    activeBackend: "rust",
    available: false,
    environmentOverride: false,
    frontendAvailable: false,
    helpers: [],
    ...overrides,
  };
}

describe("experimentalRuntimeSchema", () => {
  it("accepts legacy hostd payloads without frontend fields", () => {
    const parsed = experimentalRuntimeSchema.parse(baseRuntime());
    expect(parsed.frontendAvailable).toBe(false);
    expect(parsed.activeFrontend).toBeUndefined();
    expect(parsed.frontendFallbackReason).toBeUndefined();
  });

  it("accepts additive Blood Frontend runtime fields", () => {
    const parsed = experimentalRuntimeSchema.parse(
      baseRuntime({
        frontendAvailable: true,
        requestedFrontend: "blood",
        activeFrontend: "electron",
        frontendEnvironmentOverride: false,
        frontendFallbackReason: "handshake",
        frontendFallbackDetail: "Blood Frontend timed out.",
        frontendVersion: "0.2.0",
      }),
    );
    expect(parsed.requestedFrontend).toBe("blood");
    expect(parsed.activeFrontend).toBe("electron");
    expect(parsed.frontendFallbackReason).toBe("handshake");
    expect(parsed.frontendVersion).toBe("0.2.0");
  });
});

describe("pendingFrontendRestart", () => {
  it("returns false when environment override is active", () => {
    expect(
      pendingFrontendRestart(
        true,
        baseRuntime({
          frontendAvailable: true,
          activeFrontend: "electron",
          frontendEnvironmentOverride: true,
        }),
      ),
    ).toBe(false);
    expect(
      pendingFrontendRestart(
        false,
        baseRuntime({
          frontendAvailable: true,
          activeFrontend: "blood",
          frontendEnvironmentOverride: true,
        }),
      ),
    ).toBe(false);
  });

  it("defaults omitted activeFrontend to electron", () => {
    expect(pendingFrontendRestart(false, baseRuntime({ frontendAvailable: true }))).toBe(false);
    expect(pendingFrontendRestart(true, baseRuntime({ frontendAvailable: true }))).toBe(true);
    expect(pendingFrontendRestart(true, baseRuntime({ frontendAvailable: false }))).toBe(false);
  });

  it("does not prompt a restart into Blood after a fallback reason is latched", () => {
    expect(
      pendingFrontendRestart(
        true,
        baseRuntime({
          frontendAvailable: true,
          activeFrontend: "electron",
          frontendFallbackReason: "crashed",
        }),
      ),
    ).toBe(false);
  });

  it("always allows restarting back to Electron when Blood is active", () => {
    expect(
      pendingFrontendRestart(
        false,
        baseRuntime({
          frontendAvailable: false,
          activeFrontend: "blood",
        }),
      ),
    ).toBe(true);
    expect(
      pendingFrontendRestart(
        true,
        baseRuntime({
          frontendAvailable: true,
          activeFrontend: "blood",
        }),
      ),
    ).toBe(false);
  });
});

describe("bloodFrontend shared schemas & target resolution", () => {
  it("resolves candidate targets in platform preference order", () => {
    expect(bloodFrontendCandidateTargets("darwin", "arm64")).toEqual([
      "darwin-arm64",
      "darwin-universal",
    ]);
    expect(bloodFrontendCandidateTargets("darwin", "x64")).toEqual([
      "darwin-x64",
      "darwin-universal",
    ]);
    expect(bloodFrontendCandidateTargets("linux", "x64")).toEqual(["linux-x64"]);
    expect(bloodFrontendCandidateTargets("linux", "arm64")).toEqual(["linux-arm64"]);
    expect(bloodFrontendCandidateTargets("win32", "x64")).toEqual(["win32-x64"]);
    expect(bloodFrontendCandidateTargets("win32", "arm64")).toEqual([]);
  });

  it("validates manifest, hello, and ready schemas", () => {
    expect(
      bloodFrontendManifestSchema.safeParse({
        formatVersion: 1,
        frontend: "poracode-blood-frontend",
        frontendVersion: "0.1.0",
        protocolVersion: 1,
        targets: ["darwin-arm64"],
        artifacts: {
          "darwin-arm64": {
            relativePath: "darwin-arm64/poracode-blood-frontend",
            bytes: 1234,
            sha256: "a".repeat(64),
          },
        },
      }).success,
    ).toBe(true);

    expect(
      bloodFrontendManifestSchema.safeParse({
        formatVersion: 1,
        frontend: "poracode-blood-frontend",
        frontendVersion: "not-semver",
        protocolVersion: 1,
        targets: ["darwin-arm64"],
        artifacts: {
          "darwin-arm64": {
            relativePath: "darwin-arm64/poracode-blood-frontend",
            bytes: 1234,
            sha256: "a".repeat(64),
          },
        },
      }).success,
    ).toBe(false);

    const hello = bloodFrontendHelloSchema.parse({
      frontend: "poracode-blood-frontend",
      frontendVersion: "0.1.0",
      protocolVersion: 1,
      platform: "darwin",
      arch: "universal",
    });
    expect(isCompatibleBloodFrontendHello(hello, "darwin", "arm64")).toBe(true);
    expect(isCompatibleBloodFrontendHello(hello, "linux", "arm64")).toBe(false);

    expect(
      bloodFrontendReadyMessageSchema.safeParse({ type: "ready", protocolVersion: 1, pid: 123 })
        .success,
    ).toBe(true);
    expect(
      bloodFrontendReadyMessageSchema.safeParse({ type: "ready", protocolVersion: 2 }).success,
    ).toBe(false);

    expect(bloodFrontendCommandSchema.safeParse({ type: "focus" }).success).toBe(true);
    expect(
      bloodFrontendCommandSchema.safeParse({
        type: "bootstrap",
        protocolVersion: 1,
        pairingUrl: "http://127.0.0.1:41234/#token=secret",
      }).success,
    ).toBe(true);
    expect(
      bloodFrontendCommandSchema.safeParse({
        type: "bootstrap",
        protocolVersion: 2,
        pairingUrl: "http://127.0.0.1:41234/#token=secret",
      }).success,
    ).toBe(false);
    expect(
      bloodFrontendCommandSchema.safeParse({
        type: "bootstrap",
        protocolVersion: 1,
        pairingUrl: "",
      }).success,
    ).toBe(false);
    expect(bloodFrontendCommandSchema.safeParse({ type: "unknown" }).success).toBe(false);
  });
});
