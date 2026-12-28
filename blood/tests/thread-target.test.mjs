import assert from "node:assert/strict";
import { test } from "node:test";
import { chromium } from "playwright";
import { standalone } from "./host.mjs";
import {
  documentTarget,
  finishThreadTarget,
  parsePushThreadPath,
} from "../packages/app_web/browser/thread-path.js";

await test("push paths preserve the deployment, decode the id once and cannot move between mount points", () => {
  assert.deepEqual(parsePushThreadPath("/thread/host-thread-1"), {
    threadId: "host-thread-1",
    homePath: "/",
  });
  assert.deepEqual(parsePushThreadPath("/app/thread/host-thread-1/"), {
    threadId: "host-thread-1",
    homePath: "/app/",
  });
  assert.equal(
    parsePushThreadPath("/thread/remote%3Ahost%3Athread%3At1").threadId,
    "remote:host:thread:t1",
  );
  assert.equal(parsePushThreadPath("/thread/a+b").threadId, "a+b");
  for (const invalid of [
    "/",
    "/threads/t1",
    "/thread/",
    "/thread/a/b",
    "/other",
    "//a/thread/t",
    "/app/thread/%",
    "/thread/.",
    "/thread/..",
    "/thread/%2F",
    "/thread/%5c",
    "/thread/%00",
    "/thread/%23",
    "/thread/%3F",
    "/thread/" + "a".repeat(513),
  ])
    assert.equal(parsePushThreadPath(invalid), null);
  const scope = "https://example.test/a/";
  assert.equal(documentTarget("https://other.test/a/thread/t1", scope), null);
  assert.equal(documentTarget("https://example.test/b/thread/t1", scope), null);
  assert.equal(documentTarget(scope + "thread/t1?host=elsewhere", scope), null);
  const found = documentTarget(scope + "thread/t1", scope);
  const events = [];
  const win = {
    history: {
      replaceState(...x) {
        events.push(x);
      },
    },
    location: { pathname: "/a/thread/other" },
  };
  finishThreadTarget(found, win);
  assert.deepEqual(events, []);
  win.location.pathname = "/a/thread/t1";
  finishThreadTarget(found, win);
  assert.deepEqual(events, [[null, "", "/a/"]]);
});

await test("notification clicks reopen a paired host thread at phone and desktop widths and remove the path after activation", async () => {
  await standalone(
    async ({ link, url }) => {
      const browser = await chromium.launch();
      try {
        const session = await browser.newContext({ serviceWorkers: "block" });
        session.setDefaultTimeout(7500);
        const page = await session.newPage();
        const errors = [];
        const history = [];
        const approvals = [];
        page.on("pageerror", (e) => errors.push(e.name));
        page.on("request", (r) => {
          const path = new URL(r.url()).pathname;
          if (path.endsWith("/history")) history.push(path);
          if (path === "/oauth/token") approvals.push(r.postDataJSON().grantType);
          if (path.endsWith("/command") || path.endsWith("/send"))
            errors.push("unexpected command");
        });
        const snapshot = page.waitForResponse(
          (r) => new URL(r.url()).pathname === "/api/snapshot" && r.ok(),
        );
        await page.goto(link);
        const threads = (await (await snapshot).json()).threads;
        const selected = threads.find((t) => t.title === "Workspace review");
        assert.ok(selected);
        const target = "/thread/" + encodeURIComponent(selected.id);
        for (const width of [390, 1280]) {
          await page.setViewportSize({ width, height: 844 });
          await page.goto(url + target);
          await page.getByRole("button", { name: "Copy code", exact: true }).first().waitFor();
          await page.waitForURL(url + "/");
          assert.ok(
            await page.evaluate(
              () => !document.activeElement?.matches("textarea,input,[contenteditable=true]"),
            ),
          );
          await page.reload();
          await page
            .getByRole("button", { name: "Workspace review", exact: true })
            .first()
            .waitFor();
          assert.equal(
            await page.getByRole("button", { name: "Copy code", exact: true }).count(),
            0,
          );
        }
        assert.equal(history.filter((p) => p.includes(selected.id)).length, 2);
        const missing = page.waitForResponse(
          (r) => new URL(r.url()).pathname === "/api/threads/does-not-exist/history",
        );
        await page.goto(url + "/thread/does-not-exist");
        assert.equal((await missing).status(), 404);
        await page.getByRole("button", { name: "New thread", exact: true }).first().waitFor();
        assert.equal(new URL(page.url()).pathname, "/thread/does-not-exist");
        assert.equal(history.filter((p) => p.includes("does-not-exist")).length, 1);
        assert.deepEqual(approvals, ["pairing-token"]);
        assert.deepEqual(errors, []);
      } finally {
        await browser.close();
      }
    },
    { seedAgent: true, seedTools: true },
  );
});
