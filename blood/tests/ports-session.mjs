import { strict as assert } from "node:assert";
import { chromium } from "playwright";
import { standalone } from "./host.mjs";

export const samplePort = {
  id: "ceb06ad5-d58a-4321-a86c-de56d4525f1a",
  targetPort: 3000,
  listenPort: 47111,
  createdAt: 1,
};

export async function forwardPanel(width, exercise, options = {}) {
  await standalone(
    async ({ link, url }) => {
      const browser = await chromium.launch();
      try {
        const ctx = await browser.newContext({
          viewport: { width, height: 844 },
          hasTouch: true,
          serviceWorkers: "block",
          reducedMotion: "reduce",
        });
        const page = await ctx.newPage();
        const errors = [];
        const requests = [];
        page.setDefaultTimeout(7500);
        page.on("pageerror", (error) => errors.push(error.name));
        const button = (name) => page.getByRole("button", { name, exact: true }).first();
        const tap = async (name, role = "button") => {
          const target = page.getByRole(role, { name, exact: true }).first();
          await target.waitFor();
          const b = await target.boundingBox();
          assert.ok(b && b.width > 0 && b.height > 0);
          await page.touchscreen.tap(b.x + b.width / 2, b.y + b.height / 2);
        };
        // Never use the system clipboard or open a real browser tab. Keep
        // any in-memory test credentials out of assertion failure messages.
        await page.addInitScript(() => {
          window.copies = [];
          window.opened = [];
          window.blockOpens = false;
          Object.defineProperty(navigator, "clipboard", {
            value: {
              writeText: async (text) => {
                window.copies.push(text);
              },
            },
          });
          window.open = (address, target) => {
            if (window.blockOpens) return null;
            if (address !== "about:blank" || target !== "_blank")
              throw Error("unexpected browser handoff");
            const tab = {
              opener: window,
              document: document.implementation.createHTMLDocument(),
              location: {
                replace(value) {
                  if (
                    tab.opener !== null ||
                    !tab.document.head.querySelector("meta[name=referrer][content=no-referrer]")
                  )
                    throw Error("opener not isolated");
                  window.opened.push(value);
                },
              },
            };
            return tab;
          };
        });
        const state = { active: !!options.active, tickets: 0, status: 200, omitEntry: false };
        const detected = [{ port: 3000, protocol: "http", label: "Frontend" }];
        await page.route("**/api/ports**", async (route) => {
          const req = route.request();
          const path = new URL(req.url()).pathname;
          const body = req.method() === "POST" ? req.postDataJSON() : null;
          requests.push({ path, body });
          if (options.live && body) {
            // Only the listener created by this test can be targeted.
            if (path === "/api/ports/forward") {
              assert.equal(body.targetPort, options.live);
            } else assert.equal(body.id, state.owned?.id);
            const response = await route.fetch();
            if (response.ok()) {
              if (path === "/api/ports/forward") {
                const { forward } = await response.json();
                assert.equal(forward.targetPort, options.live);
                state.owned = forward;
                state.active = true;
              } else if (path === "/api/ports/unforward") {
                state.active = false;
              }
            }
            return route.fulfill({ response });
          }
          let data;
          switch (path) {
            case "/api/ports":
              // Do not inspect other listeners on this machine.
              data = {
                detected: options.live ? [] : detected,
                forwards: state.active ? [state.owned ?? samplePort] : [],
              };
              break;
            case "/api/ports/forward":
              if (body.targetPort !== 3000) throw Error("wrong target");
              state.active = true;
              data = { forward: samplePort, connectTicket: "fixture-connect-ticket" };
              if (!state.omitEntry)
                data.enterPath =
                  "/forward/" + samplePort.id + "/enter?fwt=ticket" + ++state.tickets;
              break;
            case "/api/ports/enter":
              if (body.id !== samplePort.id) throw Error("wrong owner");
              if (state.status !== 200)
                return route.fulfill({
                  status: state.status,
                  json: {
                    error: "forward_browser_unavailable",
                    message: "Browser forwarding unavailable",
                  },
                });
              data = {
                enterPath: "/forward/" + samplePort.id + "/enter?fwt=ticket" + ++state.tickets,
              };
              break;
            case "/api/ports/unforward":
              if (body.id !== samplePort.id) throw Error("wrong owner");
              state.active = false;
              data = { ok: true };
              break;
            default:
              throw Error("unexpected port request");
          }
          await route.fulfill({ json: data });
        });
        const settings = page.waitForResponse(
          (r) => new URL(r.url()).pathname === "/api/settings" && r.ok(),
        );
        await page.goto(link);
        await settings;
        if (width < 768) await tap("More");
        else {
          await tap("Fork smoke source");
          await tap("Git");
        }
        await tap("Ports");
        await button("Forward a port").waitFor();
        await exercise({ page, ctx, url, state, button, tap, requests });
        assert.deepEqual(errors, []);
      } finally {
        await browser.close();
      }
    },
    { seedAgent: true, seedTools: true },
  );
}
