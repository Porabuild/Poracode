// The same compiled session reducer and encrypted browser store as the PWA.
// Hold one token exchange at the mock host boundary. The eight clients below
// share no Wasm memory. They coordinate solely through the browser adapter.
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { readFile } from "node:fs/promises";
import { openWeb, waitForSurface } from "./web.mjs";

await test("eight Wasm clients rotate once and keep using the same bearer after the original tab closes", async () => {
  const readFixture = async (name) =>
    JSON.parse(
      await readFile(
        new URL("../../protocol/remote/v3/fixtures/" + name + ".json", import.meta.url),
        "utf8",
      ),
    );
  const fixtures = {
    info: await readFixture("environment"),
    snapshot: await readFixture("shell-snapshot"),
  };
  await openWeb(async (browser, address) => {
    const page = await browser.newPage({ serviceWorkers: "block", reducedMotion: "reduce" });
    try {
      await page.goto(address);
      await waitForSurface(page);
      const report = await page.evaluate(async ({ info, snapshot }) => {
        const base = new URL(".", document.querySelector('script[type="module"]').src);
        const load = (name) => import(new URL(name, base));
        const { openWindow, compileSurfaceModule } = await load("window.js");
        const { sessionCustody } = await load("session-custody.js");
        const { sessionVault } = await load("session-vault.js");
        const contract = new Uint8Array(
          await (await fetch(new URL("contract.json", base))).arrayBuffer(),
        );
        const mod = await compileSurfaceModule(new URL("surface.wasm", base).href);
        const encoder = new TextEncoder();
        const wire = (data) => encoder.encode(JSON.stringify(data));
        const auth = (n) => ({
          accessToken: "access-" + n,
          refreshToken: "refresh-" + n,
          sessionId: "test-session",
          tokenType: "Bearer",
          expiresAt: "2030-01-01T00:00:00Z",
          scopes: ["session:read"],
        });
        const scope = new URL("/shared-rotation-proof/", location.href).href;
        const vault = sessionVault(scope, window);
        const current = () => true;
        const seed = wire({
          format: 1,
          endpoint: "https://example.test/tunnels/a",
          owner: info.desktopId,
          protocolVersion: info.protocolVersion,
          ...auth(0),
        });
        if (!(await vault.save(seed, null, true, current)))
          throw Error("Failed to provision the test session");
        seed.fill(0);
        const clients = [];
        const boot = async (n) => {
          const w = await openWindow(mod, 390, 844, true);
          const port = w.port;
          const client = { w, port, custody: sessionCustody(port, { scope }) };
          clients.push(client);
          if (
            !port.configure(true, String(n).padStart(32, "0")) ||
            !port.contract(contract) ||
            !(await client.custody.restore())
          )
            throw Error("Session restore failed");
          const discover = port.next();
          if (
            discover?.operation !== "environment" ||
            discover.bearer ||
            !port.receive(discover, 200, wire(info))
          )
            throw Error("Unexpected discovery");
          const view = port.next();
          if (
            view?.operation !== "shell-snapshot" ||
            view.bearer !== auth(n <= 8 ? 0 : 1).accessToken ||
            !port.receive(view, 200, wire(snapshot))
          )
            throw Error("Unauthorized snapshot");
          return client;
        };
        const release = Promise.withResolvers();
        let requests = 0;
        const first = Promise.withResolvers();
        const ticket = async (client) => {
          const { port, custody } = client;
          if (client.socket) {
            if (!port.receive(client.socket, 0, new Uint8Array()))
              throw Error("Reconnect was refused");
          }
          let read = port.next();
          if (read?.operation !== "websocket-ticket") throw Error("Missing ticket request");
          if (read.bearer === auth(0).accessToken) {
            if (!port.receive(read, 401, wire({}))) throw Error("Bearer expiry was refused");
            const rotate = port.next();
            if (
              rotate?.operation !== "token-exchange" ||
              rotate.bearer ||
              JSON.parse(rotate.body).refreshToken !== auth(0).refreshToken
            )
              throw Error("Unexpected grant request");
            await custody.exchange(rotate, AbortSignal.timeout(12000), current, async () => {
              requests++;
              first.resolve();
              await release.promise;
              const response = wire(auth(1));
              try {
                return { status: 200, ok: port.receive(rotate, 200, response) };
              } finally {
                response.fill(0);
              }
            });
            read = port.next();
          }
          if (
            read?.operation !== "websocket-ticket" ||
            read.bearer !== auth(1).accessToken ||
            !port.receive(read, 200, wire({ ticket: "ticket", expiresAt: "2030-01-01T00:00:00Z" }))
          )
            throw Error("A client reused an expired bearer");
          client.socket = port.next();
          if (
            client.socket?.method !== "WS" ||
            !port.holdsStream(client.socket.epoch, client.socket.serial)
          )
            throw Error("Missing new stream");
          return new URL(client.socket.path, location.href).searchParams.get("ticket");
        };
        try {
          for (let n = 1; n <= 8; n++) await boot(n);
          const concurrent = Promise.all(clients.map(ticket));
          await Promise.race([concurrent, first.promise]);
          const held = requests;
          release.resolve();
          const tickets = await concurrent;
          const original = clients.shift();
          original.w.close();
          const cold = await boot(9);
          const after = await ticket(cold);
          const repeated = [];
          for (let i = 0; i < 27; i++) repeated.push(await ticket(i % 2 ? clients[1] : cold));
          return { tickets, after, repeated, held, requests };
        } finally {
          release.resolve();
          for (const client of clients) client.w.close();
          const saved = await vault.read();
          if (saved) {
            saved.bytes.fill(0);
            await vault.forget(saved.version);
          }
        }
      }, fixtures);
      assert.equal(report.held, 1);
      assert.deepEqual(report.tickets, Array(8).fill("ticket"));
      assert.equal(report.after, "ticket");
      assert.deepEqual(report.repeated, Array(27).fill("ticket"));
      assert.equal(report.requests, 1);
    } finally {
      await page.close();
    }
  });
});
