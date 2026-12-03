import { describe, expect, it } from "vitest";
import type { AgentAuthMethod } from "@/shared/contracts";
import { mergeSpawnEnv, withBaseSpawnEnv, withCommandBaseSpawnEnv } from "./spawnEnv";

describe("mergeSpawnEnv", () => {
  describe("returns undefined when nothing is contributed", () => {
    it("undefined, undefined", () => {
      expect(mergeSpawnEnv(undefined, undefined)).toBeUndefined();
    });

    it("no arguments", () => {
      expect(mergeSpawnEnv()).toBeUndefined();
    });
  });

  it("lets later (more specific) layers win", () => {
    expect(mergeSpawnEnv({ A: "base", B: "base" }, { A: "lane" })).toEqual({
      A: "lane",
      B: "base",
    });
  });

  it("does not mutate its inputs", () => {
    const base = { A: "base" };
    mergeSpawnEnv(base, { A: "lane" });
    expect(base).toEqual({ A: "base" });
  });
});

describe("withBaseSpawnEnv", () => {
  const terminal = { type: "terminal", id: "login", name: "Login" } as const;

  it("applies the base env to terminal auth methods", () => {
    expect(withBaseSpawnEnv([terminal], { A: "1" })).toEqual([
      { type: "terminal", id: "login", name: "Login", env: { A: "1" } },
    ]);
  });

  it("keeps a method's own env winning on conflict", () => {
    expect(withBaseSpawnEnv([{ ...terminal, env: { A: "method" } }], { A: "base" })).toEqual([
      { type: "terminal", id: "login", name: "Login", env: { A: "method" } },
    ]);
  });

  it("leaves non-terminal auth methods untouched", () => {
    const envVar: AgentAuthMethod = { type: "env_var", id: "key", name: "API key", vars: [] };
    expect(withBaseSpawnEnv([envVar], { A: "1" })).toEqual([envVar]);
  });

  it("is a no-op without a base env", () => {
    expect(withBaseSpawnEnv([terminal], undefined)).toEqual([terminal]);
  });
});

describe("withCommandBaseSpawnEnv", () => {
  const command: import("./types").CommandSpec = { command: "agy", args: ["--version"] };

  it("applies the base env to a command without its own env", () => {
    expect(withCommandBaseSpawnEnv(command, { A: "1" })).toEqual({
      command: "agy",
      args: ["--version"],
      env: { A: "1" },
    });
  });

  it("lets the command's own env win on conflict", () => {
    expect(
      withCommandBaseSpawnEnv({ ...command, env: { A: "command" } }, { A: "base", B: "base" }),
    ).toEqual({
      command: "agy",
      args: ["--version"],
      env: { A: "command", B: "base" },
    });
  });

  it("returns the same object when nothing is contributed", () => {
    expect(withCommandBaseSpawnEnv(command, undefined)).toBe(command);
  });

  it("preserves lane-specific extras on the command", () => {
    // Callers pass supersets of CommandSpec (a one-shot's `stdin`, an
    // `isolateCwd` flag) and read those fields back off the result.
    const oneShot = { ...command, stdin: "prompt", isolateCwd: true };
    expect(withCommandBaseSpawnEnv(oneShot, { A: "1" })).toEqual({
      ...oneShot,
      env: { A: "1" },
    });
  });
});
