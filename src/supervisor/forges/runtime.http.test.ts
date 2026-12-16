import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  resolveHostd: vi.fn<() => string | undefined>(() => "/fixture/hostd"),
  runNativeCommand: vi.fn<typeof import("@/shared/native/runNativeCommand").runNativeCommand>(),
}));

vi.mock("@/shared/native/hostdBinary", () => ({
  tryResolveHostdBinary: mocks.resolveHostd,
}));
vi.mock("@/shared/native/runNativeCommand", () => ({
  runNativeCommand: mocks.runNativeCommand,
}));
vi.mock("../wsl/runtime", () => ({
  resolveDistroArch: vi.fn<() => Promise<"x64" | "arm64">>(),
  markDistroBinaryExecutable: vi.fn<() => Promise<boolean>>(),
}));
vi.mock("../wsl/wslDeploy", () => ({
  deployFilesToWslHome: vi.fn<() => Promise<{ linuxBaseDir: string }>>(),
  resolveWslHelpersDir: vi.fn<() => string | undefined>(),
}));

import { ForgeRuntime } from "./runtime";

describe("native forge HTTP transport", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    mocks.resolveHostd.mockReset().mockReturnValue("/fixture/hostd");
    mocks.runNativeCommand.mockReset();
  });

  it("sends authenticated request only over stdin and decodes a bounded response", async () => {
    vi.stubEnv("GITLAB_TOKEN", "never-forward-this-environment-value");
    vi.stubEnv("NODE_EXTRA_CA_CERTS", "/fixture/custom-ca.pem");
    mocks.runNativeCommand.mockResolvedValue({
      stdout: JSON.stringify({
        ok: true,
        status: 302,
        headers: { location: "https://forge.example/api/page-2" },
        bodyBase64: Buffer.from("redirect response").toString("base64"),
      }),
      stderr: "",
    });

    const runtime = new ForgeRuntime(() => undefined);
    const response = await runtime.http({ kind: "posix", path: "/repo" })({
      url: "https://forge.example/api/page-1",
      method: "GET",
      headers: { Authorization: "Bearer fixture-token" },
    });

    expect(response).toEqual({
      status: 302,
      headers: { location: "https://forge.example/api/page-2" },
      body: "redirect response",
    });
    expect(mocks.runNativeCommand).toHaveBeenCalledTimes(1);
    const [binary, args, options] = mocks.runNativeCommand.mock.calls[0]! as [
      string,
      string[],
      { input: string; env: NodeJS.ProcessEnv; timeout: number; maxBuffer: number },
    ];
    expect(binary).toBe("/fixture/hostd");
    expect(args).toEqual(["--forge-http-stdio"]);
    expect(JSON.parse(options.input)).toMatchObject({
      url: "https://forge.example/api/page-1",
      headers: { Authorization: "Bearer fixture-token" },
    });
    expect(options.env).toEqual({ NODE_EXTRA_CA_CERTS: "/fixture/custom-ca.pem" });
    expect(options.env).not.toHaveProperty("GITLAB_TOKEN");
    expect(options).toMatchObject({ timeout: 32_000 });
    expect(options.maxBuffer).toBe(68 * 1024 * 1024);
  });

  it("honors explicit Node environment proxy opt-in and forwards bypass rules", async () => {
    vi.stubEnv("NODE_USE_ENV_PROXY", "1");
    vi.stubEnv("HTTPS_PROXY", "http://proxy-user:proxy-pass@proxy.example:8080");
    vi.stubEnv("NO_PROXY", ".internal.example,localhost");
    mocks.runNativeCommand.mockResolvedValue({
      stdout: JSON.stringify({
        ok: true,
        status: 200,
        headers: {},
        bodyBase64: Buffer.from("{}").toString("base64"),
      }),
      stderr: "",
    });

    await new ForgeRuntime(() => undefined).http({ kind: "posix", path: "/repo" })({
      url: "https://forge.example/api",
      method: "GET",
      headers: {},
    });

    const options = mocks.runNativeCommand.mock.calls[0]![2] as { input: string };
    expect(JSON.parse(options.input)).toMatchObject({
      proxyUrl: "http://proxy-user:proxy-pass@proxy.example:8080",
      noProxy: ".internal.example,localhost",
    });
  });

  it("collapses malformed or failed helper replies to the existing generic error", async () => {
    mocks.runNativeCommand.mockResolvedValue({ stdout: "null", stderr: "" });
    await expect(
      new ForgeRuntime(() => undefined).http({ kind: "posix", path: "/repo" })({
        url: "https://forge.example/api",
        method: "GET",
        headers: {},
      }),
    ).rejects.toThrow("Source host request failed");
    mocks.runNativeCommand.mockRejectedValue(new Error("secret-bearing process failure"));
    await expect(
      new ForgeRuntime(() => undefined).http({ kind: "posix", path: "/repo" })({
        url: "https://forge.example/api",
        method: "GET",
        headers: {},
      }),
    ).rejects.toThrow("Source host request failed");
  });
});
