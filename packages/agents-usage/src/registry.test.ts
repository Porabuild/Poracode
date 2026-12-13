import { describe, expect, it } from "vitest";
import { createUsageCollectorRegistry } from "./registry";
import { createFakeHost } from "./testHost";

describe("createUsageCollectorRegistry", () => {
  it("exposes the built-in provider descriptors", () => {
    const reg = createUsageCollectorRegistry();
    expect(
      reg
        .descriptors()
        .map((d) => d.id)
        .sort(),
    ).toEqual([
      "claude",
      "codex",
      "commandcode",
      "copilot",
      "devin",
      "factory",
      "gemini",
      "grok",
      "kimi",
      "qoder",
      "qwen",
      "zai",
    ]);
    expect(reg.descriptors()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "grok",
          label: "Grok Build",
          legacyIds: ["cursor"],
          rings: { outer: ["weekly", "cursor-auto"], inner: ["cursor-api"] },
        }),
      ]),
    );
    expect(reg.has("claude")).toBe(true);
    expect(reg.has("nope")).toBe(false);
    // Muse quota is provider-owned (CLI read in the supervisor), not a built-in collector.
    expect(reg.has("muse")).toBe(false);
  });

  it("collectAll returns one snapshot per provider, auth-missing without tokens", async () => {
    const reg = createUsageCollectorRegistry();
    const snaps = await reg.collectAll(undefined, createFakeHost());
    expect(snaps).toHaveLength(reg.descriptors().length);
    expect(snaps.every((s) => s.status === "auth-missing")).toBe(true);
  });

  it("does not use a retired Cursor login when no SDK source is registered", async () => {
    const reg = createUsageCollectorRegistry();
    const snap = await reg.collect(
      "cursor",
      createFakeHost({
        tokens: { cursor: { accessToken: "retired-cli" } },
        onRequest: () => {
          throw new Error("SDK quota cannot use retired CLI credentials");
        },
      }),
    );
    expect(snap).toMatchObject({ providerId: "cursor", status: "unsupported", windows: [] });
  });

  it("yields an unsupported snapshot for an unknown provider", async () => {
    const snap = await createUsageCollectorRegistry().collect("ghost", createFakeHost());
    expect(snap.status).toBe("unsupported");
    expect(snap.providerId).toBe("ghost");
  });

  it("catches a collector throwing into an error snapshot (no leak)", async () => {
    const reg = createUsageCollectorRegistry([
      {
        descriptor: {
          id: "boom",
          label: "Boom",
          mechanism: "oauth-endpoint",
          needsLogin: false,
          windowIds: [],
        },
        collect: () => Promise.reject(new Error("kaboom")),
      },
    ]);
    const snap = await reg.collect("boom", createFakeHost());
    expect(snap.status).toBe("error");
    expect(snap.error).toBe("kaboom");
  });

  it("accepts a caller-supplied extra collector", () => {
    const reg = createUsageCollectorRegistry([
      {
        descriptor: {
          id: "grok",
          label: "Grok Build",
          mechanism: "cookie",
          needsLogin: true,
          windowIds: ["monthly"],
        },
        collect: (host) =>
          Promise.resolve({
            providerId: "grok",
            status: "ok" as const,
            windows: [],
            fetchedAt: host.now(),
          }),
      },
    ]);
    expect(reg.has("grok")).toBe(true);
    expect(reg.descriptors().find((d) => d.id === "grok")?.needsLogin).toBe(true);
  });
});
