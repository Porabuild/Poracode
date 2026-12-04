import { describe, expect, it } from "vitest";
import type { ProjectLocation } from "@/shared/contracts";
import type { ModelSelection } from "@/shared/selectionBinding.schemas.ts";
import { createAgentRegistry } from "./registry";

/**
 * `AgentCapability.supportsOneShot` is declared statically per adapter but is
 * consumed by the renderer to hide interactive-only providers from the one-shot
 * AI settings selectors (Title / Commit Message generation). This test keeps the
 * static flag honest: it must agree with whether the adapter actually implements
 * a one-shot execution path (`runOneShot` or `buildOneShotCommand`). Otherwise a
 * provider could be offered for a one-shot task it then refuses to run, or
 * hidden despite being capable.
 */
describe("supportsOneShot capability", () => {
  const adapters = createAgentRegistry();

  it("covers every built-in adapter", () => {
    expect(adapters.length).toBeGreaterThan(0);
  });

  it.each(adapters.map((adapter) => [adapter.kind, adapter] as const))(
    "matches the actual one-shot execution path for %s",
    (_kind, adapter) => {
      const hasOneShotPath =
        typeof adapter.runOneShot === "function" ||
        typeof adapter.buildOneShotCommand === "function";
      expect(adapter.capabilities.supportsOneShot ?? false).toBe(hasOneShotPath);
    },
  );

  it.each(adapters.map((adapter) => [adapter.kind, adapter] as const))(
    "matches the actual text-only one-shot execution path for %s",
    (_kind, adapter) => {
      const hasTextOnlyPath =
        typeof adapter.runTextOnlyOneShot === "function" ||
        typeof adapter.buildTextOnlyOneShotCommand === "function";
      expect(adapter.capabilities.supportsTextOnlyOneShot ?? false).toBe(hasTextOnlyPath);
    },
  );

  it("only advertises text-only one-shots where the provider can enforce them", () => {
    const supported = adapters
      .filter((adapter) => adapter.capabilities.supportsTextOnlyOneShot === true)
      .map((adapter) => adapter.kind)
      .sort();
    expect(supported).toEqual(["claude", "opencode", "pi"]);
  });

  it("marks every first-class adapter as one-shot capable", () => {
    // First-class providers all expose a headless generation path.
    const missing = adapters
      .filter((adapter) => adapter.capabilities.supportsOneShot !== true)
      .map((adapter) => adapter.kind);
    expect(missing).toEqual([]);
  });

  it("includes Grok now that it implements the `grok -p` headless path", () => {
    const grok = adapters.find((adapter) => adapter.kind === "grok");
    expect(grok).toBeDefined();
    expect(grok?.capabilities.supportsOneShot).toBe(true);
    expect(typeof grok?.buildOneShotCommand).toBe("function");
  });

  it("includes Muse through its positional muse exec prompt path", () => {
    const muse = adapters.find((adapter) => adapter.kind === "muse");
    expect(muse).toBeDefined();
    expect(muse?.capabilities.supportsOneShot).toBe(true);
    expect(muse?.runOneShot).toBeUndefined();
    expect(typeof muse?.buildOneShotCommand).toBe("function");
  });
});

/** Positionals must disagree visibly before a provider can perform effects. */
describe("one-shot builder projection inventory", () => {
  const location: ProjectLocation = { kind: "posix", path: "/repo" };
  const adapters = createAgentRegistry();
  const lanes = adapters.flatMap((adapter) =>
    (["buildOneShotCommand", "buildTextOnlyOneShotCommand"] as const).flatMap((lane) =>
      adapter[lane] ? [{ adapter, lane }] : [],
    ),
  );

  const selection: ModelSelection = { model: "fixture-model", effort: "", fast: false };
  const disagreements = [
    { axis: "model", model: "other", effort: "", fast: false },
    { axis: "effort", model: selection.model, effort: undefined, fast: false },
    { axis: "fast", model: selection.model, effort: "", fast: undefined },
  ] as const;
  const cases = lanes.flatMap(({ adapter, lane }) =>
    disagreements.map((entry) => ({ adapter, lane, ...entry })),
  );

  it.each(cases)(
    "checks positionals for $adapter.kind $lane ($axis disagreement)",
    async ({ adapter, lane, model, effort, fast, axis }) => {
      const failure: unknown = await Promise.resolve()
        .then(() => adapter[lane]?.(model, effort, "title", location, fast, { selection }))
        .then(
          () => null,
          (error: unknown) => error,
        );
      expect(failure).toBeInstanceOf(Error);
      expect((failure as Error).constructor).toBe(Error);
      expect((failure as Error).message).toBe(
        `One-shot selection and its positional arguments disagree (${axis}); ` +
          "the positionals are a checked projection of one selection and cannot be resolved independently.",
      );
    },
  );
});
