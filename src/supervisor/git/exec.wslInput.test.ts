import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProjectLocation } from "@/shared/contracts";
import type { WslBridgeClient, WslGitExecResult } from "../wsl/bridge/client";
import { execGit, execGitBatchWslBridge, setWslGitBridgeClient } from "./exec";

const location = {
  kind: "wsl",
  distro: "Ubuntu",
  linuxPath: "/home/dev/repo",
  uncPath: "\\\\wsl.localhost\\Ubuntu\\home\\dev\\repo",
} satisfies ProjectLocation & { kind: "wsl" };

const OK: WslGitExecResult = { ok: true, stdout: "out", stderr: "", exitCode: 0 };

function fakeClient() {
  const gitExec = vi.fn<WslBridgeClient["gitExec"]>(async () => OK);
  const gitBatch = vi.fn<WslBridgeClient["gitBatch"]>(async (_location, batch) => ({
    results: batch.commands.map(() => OK),
  }));
  setWslGitBridgeClient({ gitExec, gitBatch } as unknown as WslBridgeClient);
  return { gitExec, gitBatch };
}

afterEach(() => setWslGitBridgeClient(undefined));

describe("WSL git stdin forwarding", () => {
  it("forwards execGit input to the bridge client", async () => {
    const { gitExec } = fakeClient();

    await execGit(location, ["update-ref", "--stdin"], { input: "delete refs/x\n" });

    expect(gitExec).toHaveBeenCalledOnce();
    expect(gitExec.mock.calls[0]![1]).toMatchObject({
      cwd: location.linuxPath,
      input: "delete refs/x\n",
    });
  });

  it("omits input when the caller passes none", async () => {
    const { gitExec } = fakeClient();

    await execGit(location, ["status"]);

    expect(gitExec.mock.calls[0]![1]).not.toHaveProperty("input");
  });

  it("forwards a batch command's input to the bridge client", async () => {
    const { gitBatch } = fakeClient();

    await execGitBatchWslBridge(
      location,
      [{ cwd: location.linuxPath, args: ["hash-object", "--stdin"], input: "hello\n" }],
      10_000,
    );

    expect(gitBatch.mock.calls[0]![1].commands[0]).toMatchObject({ input: "hello\n" });
  });
});
