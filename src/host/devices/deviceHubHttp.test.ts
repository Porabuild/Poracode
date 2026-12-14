import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { afterEach, expect, it, vi } from "vitest";
import { deviceHubHttpRequest } from "./deviceHubHttp";

const servers: ReturnType<typeof createServer>[] = [];

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(async (server) => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }),
  );
});

async function loopbackServer(
  handler: (request: IncomingMessage, response: ServerResponse, body: string) => void,
): Promise<string> {
  const server = createServer((request, response) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk: string) => (body += chunk));
    request.on("end", () => handler(request, response, body));
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing synthetic hub address.");
  return `http://127.0.0.1:${address.port}`;
}

it("uses only the authenticated loopback device hub and preserves config bytes/status", async () => {
  const observed: Array<{ method: string; path: string; auth: string | undefined; body: string }> =
    [];
  const origin = await loopbackServer((request, response, body) => {
    observed.push({
      method: request.method ?? "",
      path: request.url ?? "",
      auth: request.headers.authorization,
      body,
    });
    if (request.url === "/vendor/serve-sim/grid/api/start") {
      response.writeHead(204);
      response.end();
      return;
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end('{"screenId":3,"width":400,"height":800}');
  });
  const signal = new AbortController().signal;
  const token = "synthetic-device-hub-secret";
  const started = await deviceHubHttpRequest({
    origin,
    path: "/vendor/serve-sim/grid/api/start",
    method: "POST",
    token,
    body: '{"udid":"synthetic-udid"}',
    timeoutMs: 5_000,
    signal,
  });
  const config = await deviceHubHttpRequest({
    origin,
    path: "/vendor/serve-sim/helper/synthetic-udid/config",
    method: "GET",
    token,
    timeoutMs: 5_000,
    signal,
  });
  expect(started).toMatchObject({ ok: true, status: 204 });
  expect(started).not.toHaveProperty("body");
  expect(config).toMatchObject({ ok: true, status: 200 });
  expect(JSON.parse(new TextDecoder().decode(config.body))).toEqual({
    screenId: 3,
    width: 400,
    height: 800,
  });
  expect(observed).toEqual([
    {
      method: "POST",
      path: "/vendor/serve-sim/grid/api/start",
      auth: `Bearer ${token}`,
      body: '{"udid":"synthetic-udid"}',
    },
    {
      method: "GET",
      path: "/vendor/serve-sim/helper/synthetic-udid/config",
      auth: `Bearer ${token}`,
      body: "",
    },
  ]);
});

it("aborts and reaps the native helper when the owning signal is cancelled", async () => {
  let connectionClosed = false;
  const entered = Promise.withResolvers<void>();
  const origin = await loopbackServer((request, response) => {
    response.on("close", () => {
      connectionClosed = true;
    });
    response.writeHead(200, { "content-type": "application/json" });
    response.write('{"screenId":');
    entered.resolve();
  });
  const controller = new AbortController();
  const pending = deviceHubHttpRequest({
    origin,
    path: "/vendor/serve-sim/helper/synthetic-udid/config",
    method: "GET",
    token: "synthetic-token",
    timeoutMs: 10_000,
    signal: controller.signal,
  });
  await entered.promise;
  controller.abort();
  await expect(pending).rejects.toThrow("Device hub helper request failed.");
  await vi.waitFor(() => expect(connectionClosed).toBe(true));
});
