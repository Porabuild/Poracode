import { Readable } from "node:stream";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SavedCrew } from "@/shared/crew";
import { RemoteHttpError } from "../auth";
import { writeError } from "./httpResponses";
import { SESSION_ROUTE_HANDLERS } from "./httpRouteHandlers.session";
import type { HttpRouteCall } from "./httpRouteHandlers.shared";
import { MAX_JSON_BODY_BYTES, MAX_SETTINGS_JSON_BODY_BYTES, readJsonBody } from "./requestBody";

const MIB = 1024 * 1024;

function bodyOf(bytes: number): IncomingMessage {
  // A JSON string literal padded to the exact byte size.
  const text = JSON.stringify("x".repeat(bytes - 2));
  return Readable.from([Buffer.from(text)]) as unknown as IncomingMessage;
}

function crewLibrary(crewCount: number, roleCount: number): SavedCrew[] {
  const selection = { agentKind: "claude", model: "sonnet" };
  return Array.from({ length: crewCount }, (_crew, crew) => ({
    id: `crew-${crew}`,
    name: `Crew ${crew}`,
    lead: selection,
    policy: "crew-only" as const,
    roles: Array.from({ length: roleCount }, (_role, role) => ({
      id: `role-${role}`,
      label: `Role ${role}`,
      brief: "Reviews the assigned change and reports concrete findings back to the lead.",
      selection,
    })),
  }));
}

describe("readJsonBody", () => {
  it("defaults to 1 MiB and refuses a larger body with a typed 413", async () => {
    expect(MAX_JSON_BODY_BYTES).toBe(MIB);
    await expect(readJsonBody(bodyOf(MIB))).resolves.toBeTypeOf("string");
    await expect(readJsonBody(bodyOf(MIB + 1))).rejects.toMatchObject({
      status: 413,
      code: "body_too_large",
    });
  });

  it("honours a larger explicit cap and still enforces it", async () => {
    await expect(readJsonBody(bodyOf(2 * MIB), MAX_SETTINGS_JSON_BODY_BYTES)).resolves.toBeTypeOf(
      "string",
    );
    await expect(
      readJsonBody(bodyOf(MAX_SETTINGS_JSON_BODY_BYTES + 1), MAX_SETTINGS_JSON_BODY_BYTES),
    ).rejects.toBeInstanceOf(RemoteHttpError);
  });
});

describe("route body caps", () => {
  const servers: Server[] = [];
  afterEach(async () => {
    await Promise.all(
      servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))),
    );
  });

  const update = vi.fn<(patch: { crews?: SavedCrew[] }) => Promise<unknown>>(async () => ({}));
  const ctx = {
    requireSettingsGateway: () => ({ update }),
  } as unknown as HttpRouteCall["ctx"];

  async function post(
    route: "settings-write" | "mcp-settings-command",
    body: string,
  ): Promise<Response> {
    const server = createServer((req, res) => {
      const call = { ctx, req, res, params: {} } as unknown as HttpRouteCall;
      void Promise.resolve(SESSION_ROUTE_HANDLERS[route](call)).catch((error: unknown) =>
        writeError(res, error),
      );
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    return fetch(`http://127.0.0.1:${port}/`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    });
  }

  it("accepts a settings write above 1 MiB, such as a large saved-crew library", async () => {
    const crews = crewLibrary(500, 24);
    const body = JSON.stringify({ crews });
    expect(Buffer.byteLength(body)).toBeGreaterThan(2 * MIB);
    expect(Buffer.byteLength(body)).toBeLessThan(MAX_SETTINGS_JSON_BODY_BYTES);

    update.mockClear();
    const response = await post("settings-write", body);
    expect(response.status).toBe(200);
    expect(update).toHaveBeenCalledOnce();
    expect(update.mock.calls[0]![0].crews).toHaveLength(500);
  });

  it("still refuses a settings write above the settings cap", async () => {
    update.mockClear();
    const response = await post(
      "settings-write",
      JSON.stringify({ titleGenModel: "x".repeat(MAX_SETTINGS_JSON_BODY_BYTES) }),
    );
    expect(response.status).toBe(413);
    expect(update).not.toHaveBeenCalled();
  });

  it("keeps the 1 MiB cap on every other route", async () => {
    const response = await post(
      "mcp-settings-command",
      JSON.stringify({ padding: "x".repeat(2 * MIB) }),
    );
    expect(response.status).toBe(413);
    await expect(response.json()).resolves.toMatchObject({ error: { code: "body_too_large" } });
  });
});
