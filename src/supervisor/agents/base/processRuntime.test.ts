import { afterEach, expect, it, vi } from "vitest";
import { getWslProjectShellEnv, primeWslProjectShellEnv } from "./processRuntime";

const run = vi.hoisted(() =>
  vi.fn<(command: string, args: string[]) => Promise<{ stdout: string; stderr: string }>>(),
);
vi.mock("@/shared/native/runNativeCommand", async (original) => ({
  ...(await original<typeof import("@/shared/native/runNativeCommand")>()),
  runNativeCommand: run,
}));

afterEach(() => run.mockReset());

/** Answers like the distro's shell, including the noise a profile can print. */
function answer(args: string[]): { stdout: string; stderr: string } {
  const marker = /printf '%s\\n' '([^']+)'/.exec(args.at(-1)!)![1]!;
  return { stdout: `welcome\n${marker}\nPATH=/opt/tools/bin:/usr/bin\nLANG=C\n`, stderr: "" };
}

it("reads a WSL project's login environment without a bridge to the distro", async () => {
  run.mockImplementation(async (_command, args) => answer(args));
  const env = { PATH: "/opt/tools/bin:/usr/bin", LANG: "C" };
  expect(await primeWslProjectShellEnv("Fixture", "/a project")).toEqual(env);
  expect(getWslProjectShellEnv("Fixture", "/a project")).toEqual(env);
  const [command, args] = run.mock.calls[0]!;
  expect(command).toMatch(/wsl\.exe$/);
  expect(args.slice(0, 6)).toEqual(["-d", "Fixture", "--cd", "/a project", "--exec", "/bin/sh"]);
  expect(args.join(" ")).toContain('exec "$shell" -l -i -c "$1"');
  await primeWslProjectShellEnv("Fixture", "/a project");
  expect(run).toHaveBeenCalledTimes(1);
});

it("asks again after a distro did not answer", async () => {
  run.mockRejectedValueOnce(new Error("timed out"));
  expect(await primeWslProjectShellEnv("Starting", "/project")).toBeUndefined();
  run.mockImplementation(async (_command, args) => answer(args));
  expect(await primeWslProjectShellEnv("Starting", "/project")).toMatchObject({ LANG: "C" });
});
