import { beforeEach, describe, expect, it, vi } from "vitest";
import { startSidecarCrashReports } from "./crashReports";

const initialize = vi.hoisted(() => vi.fn<() => boolean>(() => true));
vi.mock("../diagnostics/sentry", () => ({ initializeSupervisorSentry: initialize }));

describe("startSidecarCrashReports", () => {
  beforeEach(() => {
    initialize.mockClear();
  });

  it("reads consent from the host's data root and keeps it from provider CLIs", () => {
    const env: NodeJS.ProcessEnv = {
      PORACODE_SIDECAR_DATA_DIR: "/data/root",
      PORACODE_SIDECAR_APP_VERSION: "1.2.3",
    };

    expect(startSidecarCrashReports(env)).toBe(true);
    expect(initialize).toHaveBeenCalledWith({
      baseDir: "/data/root",
      appVersion: "1.2.3",
      isDev: false,
    });
    expect(env).toEqual({});
  });

  it("reports nothing when the host names no data root", () => {
    expect(startSidecarCrashReports({ PORACODE_APP_VERSION: "1.2.3" })).toBe(false);
    expect(initialize).not.toHaveBeenCalled();
  });
});
