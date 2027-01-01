import { createServer } from "node:http";
import { describe, it, expect } from "vitest";
import { defaultSharedSettings } from "@/shared/settings";
import { pendingFrontendRestart } from "@/shared/experimentalRuntime";
import { DesktopFrontendPreference } from "./desktopFrontendPreference";
import { delegatedDesktopSettings } from "./delegatedDesktopSettings";

const status = {
  frontendAvailable: true,
  requestedFrontend: "blood",
  activeFrontend: "electron",
  frontendEnvironmentOverride: false,
} as const;
function fixture(legacy = false) {
  const values = new Map<string, string>();
  const store = {
    get: (key: string) => values.get(key) ?? null,
    setDurable: async (key: string, value: string) => {
      values.set(key, value);
    },
  };
  return () => new DesktopFrontendPreference(store, legacy);
}

describe("desktop frontend choice", () => {
  it("uses the pre-upgrade preference until a durable shell choice exists", async () => {
    const load = fixture(true);
    expect(load().enabled).toBe(true);
    await load().save(false);
    expect(load().enabled).toBe(false);
  });

  it("round-trips React → delegated Blood → React through owner-backed state", async () => {
    const load = fixture();
    const react = load();
    const snapshot = react.project({
      authorityId: "owner",
      sequence: 2,
      revisions: {},
      settings: defaultSharedSettings,
    });
    const mutation = {
      version: 1,
      authorityId: snapshot.authorityId,
      edits: [
        {
          operation: "set",
          subject: { kind: "field", field: "bloodFrontend" },
          expectedRevision: Object.values(snapshot.revisions)[0]!,
          value: true,
        },
      ],
    } as const;
    const save = () => react.mutate({ ...mutation, edits: [...mutation.edits] }, snapshot);
    const first = save();
    await expect(save()).resolves.toMatchObject({ status: "overloaded", reason: "queue-full" });
    expect((await first).status).toBe("committed");
    expect((await save()).status).toBe("conflict");
    const blood = load();
    expect(blood.enabled).toBe(true);
    const writes: string[] = [];
    const host = createServer((req, res) => {
      if (req.url === "/oauth/token") {
        res.end(JSON.stringify({ accessToken: "delegated", refreshToken: "refresh" }));
        return;
      }
      if (req.headers.authorization !== "Bearer delegated") {
        res.writeHead(401).end();
        return;
      }
      if (req.method === "POST") {
        let raw = "";
        req.on("data", (part: Buffer) => {
          raw += part.toString();
        });
        req.once("end", () => {
          writes.push(raw);
          respond();
        });
        return;
      }
      respond();
      function respond() {
        res.end(
          JSON.stringify({
            settings: {
              bloodFrontend: false,
              experimentalRuntime: {
                activeBackend: "blood",
                frontendAvailable: false,
                frontendFallbackReason: "invalid",
              },
            },
            version: 42,
          }),
        );
      }
    });
    await new Promise<void>((resolve) => host.listen(0, "127.0.0.1", resolve));
    const address = host.address();
    if (!address || typeof address === "string") throw new Error("Missing port");
    const endpoint = "http://127.0.0.1:" + address.port;
    const bridge = await delegatedDesktopSettings(endpoint + "/#token=private", blood, status);
    try {
      const local = new URL(bridge.pairingUrl).origin;
      const exchange = (credential: string) =>
        fetch(local + "/oauth/token", {
          method: "POST",
          body: JSON.stringify({ grantType: "pairing-token", credential }),
        });
      expect((await exchange("foreign")).status).toBe(403);
      expect((await exchange("private")).status).toBe(200);
      const headers = { authorization: "Bearer delegated" };
      const settings = local + "/api/settings";
      expect((await fetch(settings)).status).toBe(403);
      const read = await (await fetch(settings, { headers })).json();
      expect(read).toMatchObject({
        version: 42,
        settings: {
          bloodFrontend: true,
          experimentalRuntime: {
            activeBackend: "blood",
            frontendAvailable: true,
            activeFrontend: "blood",
          },
        },
      });
      expect(read.settings.experimentalRuntime).not.toHaveProperty("frontendFallbackReason");
      const result = await (
        await fetch(settings, {
          method: "POST",
          headers,
          body: JSON.stringify({ bloodFrontend: false }),
        })
      ).json();
      expect(result.settings.bloodFrontend).toBe(false);
      expect(pendingFrontendRestart(false, result.settings.experimentalRuntime)).toBe(true);
      expect(writes).toEqual(["{}"]);
      expect(load().enabled).toBe(false);
      expect(await (await fetch(endpoint + "/api/settings", { headers })).json()).toMatchObject({
        settings: { experimentalRuntime: { frontendAvailable: false } },
      });
    } finally {
      bridge.close();
      host.closeAllConnections();
      host.close();
    }
  });
});
