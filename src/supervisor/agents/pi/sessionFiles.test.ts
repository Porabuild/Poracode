import { afterEach, describe, expect, it, vi } from "vitest";
import {
  bindNativePiSessionScanner,
  discoverPiSessionRef,
  resolveNativePiSessionPath,
  snapshotPiPreSpawnSessions,
  type NativePiSession,
} from "./sessionFiles";

const location = { kind: "posix", path: "/projects/demo" } as const;

describe("Pi native session discovery", () => {
  let unbind: (() => void) | undefined;

  afterEach(() => {
    unbind?.();
    unbind = undefined;
    vi.unstubAllEnvs();
  });

  it("uses native results for pre-spawn snapshots and picks the newest unseen session", async () => {
    vi.stubEnv("PI_CODING_AGENT_SESSION_DIR", "/pi/sessions");
    const existing = { id: "existing", path: "/pi/sessions/group/old.jsonl", mtimeMs: 3 };
    const scanner = vi
      .fn<(sessionsDir: string, cwd: string) => Promise<NativePiSession[]>>(async () => [
        existing,
        { id: "new", path: "/pi/sessions/group/new.jsonl", mtimeMs: 2 },
        { id: "older", path: "/pi/sessions/group/older.jsonl", mtimeMs: 1 },
      ])
      .mockResolvedValueOnce([existing]);
    unbind = bindNativePiSessionScanner(scanner);

    await snapshotPiPreSpawnSessions(location);
    expect(await discoverPiSessionRef(location)).toMatchObject({ providerSessionId: "new" });
    expect(scanner).toHaveBeenNthCalledWith(1, "/pi/sessions", "/projects/demo");
    expect(scanner).toHaveBeenNthCalledWith(2, "/pi/sessions", "/projects/demo");
  });

  it("resolves a session path through native discovery", async () => {
    const scanner = vi.fn<(sessionsDir: string, cwd: string) => Promise<NativePiSession[]>>(
      async () => [{ id: "session-id", path: "/pi/sessions/group/session.jsonl", mtimeMs: 42 }],
    );
    unbind = bindNativePiSessionScanner(scanner);

    await expect(resolveNativePiSessionPath("/projects/demo", "session-id")).resolves.toBe(
      "/pi/sessions/group/session.jsonl",
    );
    expect(scanner).toHaveBeenCalledWith(expect.any(String), "/projects/demo");
  });
});
