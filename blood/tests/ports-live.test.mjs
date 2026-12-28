import { strict as assert } from "node:assert";
import { once } from "node:events";
import { createServer } from "node:http";
import { createConnection } from "node:net";
import { test } from "node:test";
import { forwardPanel } from "./ports-session.mjs";

// Reserve only a supported local port. An occupied address is left alone.
// No binding extends beyond this machine's loopback interface.
async function bindSample() {
  const served = [];
  const server = createServer((req, res) => {
    served.push(req.url);
    res.writeHead(200, { "content-type": "text/plain", "content-length": 17, connection: "close" });
    res.end("forwarded locally");
  });
  for (const port of [1420, 6006, 4321, 5174, 9000]) {
    try {
      server.listen({ host: "127.0.0.1", port, exclusive: true });
      await once(server, "listening");
      return { server, port, served };
    } catch (error) {
      if (error.code !== "EADDRINUSE") throw error;
    }
  }
  throw Error("No free fixture port in the host allowlist");
}

async function requestSample(port, ticket) {
  const socket = createConnection({ host: "127.0.0.1", port });
  socket.setTimeout(4000, () => socket.destroy(Error("local service did not respond")));
  try {
    await once(socket, "connect");
    socket.write(
      ticket + "\nGET /test-document HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
    );
    let size = 0;
    let response = "";
    for await (const part of socket) {
      size += part.length;
      assert.ok(size < 8192);
      response += part.toString("utf8");
    }
    assert.ok(response.startsWith("HTTP/1.1 200") && response.endsWith("forwarded locally"));
  } finally {
    socket.destroy();
  }
}

await test("the paired phone creates, uses and stops a real host-owned forwarding lease for an isolated HTTP server", async () => {
  const { server, port, served } = await bindSample();
  try {
    await forwardPanel(
      390,
      async ({ page, button, tap, state, requests }) => {
        const response = (path) => page.waitForResponse((r) => new URL(r.url()).pathname === path);
        await tap("Forward a port");
        const input = page.getByRole("textbox", { name: "Port", exact: true });
        await input.fill(String(port));
        const started = response("/api/ports/forward");
        await tap("Forward");
        assert.equal((await started).status(), 200);
        const title = "Port " + port + " localhost:" + port + " on desktop";
        const entry = button(title);
        await entry.waitFor();
        assert.equal(state.owned.targetPort, port);
        const entryRequest = response("/api/ports/enter");
        await tap(title);
        // The isolated owner deliberately has no public browser origin.
        assert.equal((await entryRequest).status(), 503);
        assert.equal(await page.evaluate(() => window.opened.length), 0);
        assert.equal(state.active, true);
        await tap("Actions");
        const fresh = response("/api/ports/forward");
        await tap("Copy raw address");
        assert.equal((await fresh).status(), 200);
        await page.waitForFunction(() => window.copies.length === 1);
        const [address, ticket] = await page.evaluate(() => window.copies.pop().split("\n"));
        assert.equal(address, "http://127.0.0.1:" + state.owned.listenPort + "/");
        assert.ok(ticket.length > 16 && !ticket.includes("\r"));
        await requestSample(state.owned.listenPort, ticket);
        assert.deepEqual(served, ["/test-document"]);
        const stopped = response("/api/ports/unforward");
        await tap("Stop forwarding");
        assert.equal((await stopped).status(), 200);
        await entry.waitFor({ state: "detached" });
        assert.equal(state.active, false);
        assert.equal(requests.filter((r) => r.path === "/api/ports/forward").length, 2);
        assert.equal(requests.filter((r) => r.path === "/api/ports/unforward").length, 1);
      },
      { live: port },
    );
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});
