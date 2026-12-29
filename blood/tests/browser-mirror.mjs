// Real browser bridge qualification against the disposable Electron owner.
// The reflected page is an isolated loopback fixture. No tab from a
// developer's running browser is queried, navigated, or closed.
import { strict as assert } from "node:assert";
import { once } from "node:events";
import { createServer } from "node:http";
async function delivered(promise, request) {
  let timer;
  try {
    await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("Fixture did not receive " + request)), 5000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export function observeBrowserMirror(page) {
  const events = [];
  const snapshots = [];
  page.on("websocket", (ws) => {
    ws.on("framesent", ({ payload }) => {
      const frame = JSON.parse(payload);
      if (frame.type === "browser-watch" || frame.type === "browser-unwatch")
        events.push(frame.type);
      if (frame.type === "browser-input") events.push(frame.input.kind);
    });
    ws.on("framereceived", ({ payload }) => {
      const frame = JSON.parse(payload);
      if (frame.type === "browser-frame") {
        snapshots.push({ tab: frame.tabId, jpeg: frame.data.startsWith("/9j/") });
        if (snapshots.length > 16) snapshots.shift();
      }
    });
  });
  return { events, snapshots };
}

export async function verifyBrowserMirror(client, press) {
  const { page, mirror, failures } = client;
  const { events, snapshots } = mirror;
  const button = (name) => page.getByRole("button", { name, exact: true });
  const action = (path) =>
    page
      .waitForResponse((r) => new URL(r.url()).pathname === "/api/browser/" + path, {
        timeout: 10000,
      })
      .catch((err) => {
        throw new Error(
          "Missing browser " + path + " response. Browser frames " + events.join(", "),
          { cause: err },
        );
      });
  const command = async (kind, begin) => {
    console.log("Awaiting browser command", kind);
    const [answer] = await Promise.all([action("command"), begin()]);
    assert.equal(answer.status(), 200, kind);
    const body = answer.request().postDataJSON();
    assert.equal(body.kind, kind);
    const { state } = await answer.json();
    assert.ok(Array.isArray(state.tabs));
    return { body, state };
  };
  let activated = 0;
  const loaded = Promise.withResolvers();
  const clicked = Promise.withResolvers();
  const server = createServer((req, res) => {
    res.setHeader("cache-control", "no-store");
    if (req.url === "/fixture" && req.method === "GET") {
      loaded.resolve();
      res.setHeader("content-type", "text/html; charset=utf-8");
      res.end(
        "<!doctype html><meta charset=\"utf-8\"><title>Mirror sample</title><style>body{margin:0}button{width:100vw;height:100vh;background:seaGreen;font-size:48px;color:white}</style><button onclick=\"this.style.background='indigo';fetch('/activated',{method:'POST'})\">Select</button>",
      );
      return;
    }
    if (req.url === "/activated" && req.method === "POST") {
      activated++;
      clicked.resolve();
    }
    res.writeHead(204).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = "http://127.0.0.1:" + server.address().port + "/fixture";
  const image = page.locator("img.browser-frame");
  try {
    await button("Open browser").waitFor({ timeout: 8000 });
    const [read] = await Promise.all([action("state"), press(page, button("Open browser"))]);
    assert.ok(read.ok());
    assert.deepEqual(
      (await read.json()).state.tabs,
      [],
      "Fresh controlled owner must not contain unrelated tabs",
    );
    assert.deepEqual(events, ["browser-watch"]);
    const field = page.getByRole("textbox", { name: "Search or enter address", exact: true });
    await field.fill(url);
    assert.equal(await field.inputValue(), url);
    console.log("Managed browser opened and accepted the local fixture address");
    const created = await command("create-tab", () => field.press("Enter"));
    assert.deepEqual(created.body, { kind: "create-tab", url });
    const tab = created.state.activeTabId;
    assert.ok(tab && created.state.tabs.length === 1 && created.state.tabs[0].tabId === tab);
    await page.waitForFunction(
      () => {
        const i = document.querySelector("img.browser-frame");
        return (
          i &&
          i.naturalWidth > 0 &&
          i.naturalHeight > 0 &&
          i.src.startsWith("data:image/jpeg;base64,")
        );
      },
      null,
      { timeout: 10000 },
    );
    assert.ok(snapshots.some((frame) => frame.tab === tab && frame.jpeg));
    const box = await image.boundingBox();
    assert.ok(
      box && box.width > 100 && box.height > 100 && box.x > 600,
      "Browser must be the final right column",
    );
    assert.equal(await image.evaluate((node) => getComputedStyle(node).pointerEvents), "none");
    await delivered(loaded.promise, "the navigation");
    await page.waitForFunction(() => document.querySelector("img.browser-frame")?.complete, null, {
      timeout: 5000,
    });
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    await delivered(clicked.promise, "the mirrored click");
    assert.ok(events.includes("tap"), "Blood must map an input through the live mirror");
    assert.equal(activated, 1, "The host must deliver exactly one pointer gesture to its own page");
    await page.setViewportSize({ width: 390, height: 844 });
    await button("Return to app").waitFor({ timeout: 7000 });
    const small = await image.boundingBox();
    assert.ok(small && small.x >= 0 && small.x + small.width <= 390);
    await page.setViewportSize({ width: 1440, height: 900 });
    await button("Close browser").waitFor({ timeout: 7000 });
    assert.equal(events.filter((x) => x === "browser-watch").length, 1);
    const closed = await command("close-tab", () => press(page, button("Close tab")));
    assert.equal(closed.body.tabId, tab);
    assert.deepEqual(closed.state.tabs, []);
    await image.waitFor({ state: "detached" });
    await press(page, button("Close browser"));
    await button("Open browser").waitFor({ timeout: 7000 });
    assert.equal(events.filter((x) => x === "browser-unwatch").length, 1);
    assert.equal(activated, 1);
    assert.equal(events.filter((x) => x === "tap").length, 1);
    assert.deepEqual(failures, []);
    console.log(
      "Managed browser mirror — tab, JPEG, pointer delivery, compact resize, close and unwatch passed",
    );
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}
