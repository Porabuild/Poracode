import { strict as assert } from "node:assert";
import { samplePort } from "./ports-session.mjs";

export const portScene = (scene) => scene === "ports" || scene === "ports-actions";

// The mock OS commands and the browser-side listener fixture describe
// the same two public development services. Do not copy unknown rows.
export async function desktopListeners(page) {
  const snapshot = await page.evaluate(async () => {
    const { ports } = await window.poracode.listLocalPorts();
    const [preview, docs] = ports;
    if (
      ports.length !== 2 ||
      preview?.processName !== "Preview" ||
      preview.port !== 3000 ||
      docs?.processName !== "Docs" ||
      docs.port !== 5173 ||
      !ports.every((p) => p.address === "127.0.0.1" && (p.pid === 3123456 || p.pid === 3123457))
    )
      return null;
    return { ports };
  });
  assert.ok(snapshot, "A session with the isolated listener fixture is required");
  return JSON.stringify(snapshot);
}

export async function installListenerSnapshot(page) {
  await page.route("**/api/ports", (route) => {
    assert.equal(route.request().method(), "GET");
    return route.fulfill({
      json: {
        detected: [
          { port: 3000, protocol: "http", label: "Preview" },
          { port: 5173, protocol: "http", label: "Docs" },
        ],
        forwards: [samplePort],
      },
    });
  });
}

export async function showDesktopPorts(page, scene) {
  await page.evaluate(() => {
    const { app, panel } = window.__poracodeDev.stores;
    const item = app.getState().threads.find((t) => t.title === "Fork smoke source");
    panel.getState().openPortsPanel();
    panel.getState().setRightPanelRevealed({ focusKey: item.id, tabs: ["ports"] });
  });
  const button = page.getByRole("button", { name: "Actions for port 3000", exact: true });
  await button.waitFor({ timeout: 7000 });
  if (scene === "ports-actions") {
    await button.click({ timeout: 7000 });
    await page.getByText("Copy address", { exact: true }).first().waitFor({ timeout: 7000 });
  }
}

export async function showPairedPorts(client, scene, select, referenceThread, press) {
  const { reference, page, viewport } = client;
  const compact = viewport.width < 768;
  const button = (name) =>
    page.getByRole("button", { name, exact: true }).filter({ visible: true }).first();
  if (!portScene(client.current)) {
    await installListenerSnapshot(page);
    if (compact) {
      await select("More");
      if (reference) await referenceThread(page, "Ports").click({ timeout: 7000 });
      else await select("Ports");
    } else {
      const history = page.waitForResponse(
        (r) => new URL(r.url()).pathname.endsWith("/history") && r.ok(),
        { timeout: 10000 },
      );
      const row = reference ? referenceThread(page) : button("Fork smoke source");
      await Promise.all([history, reference ? row.click({ timeout: 7000 }) : press(page, row)]);
      const tools = button("Show thread tools");
      const git = button("Git");
      await tools.or(git).first().waitFor({ timeout: 7000 });
      if (await tools.isVisible()) {
        if (reference) {
          await tools.focus();
          await page.keyboard.press("Enter");
          await page
            .getByRole("menuitem", { name: "Git", exact: true })
            .first()
            .click({ timeout: 7000 });
        } else {
          await press(page, tools);
          await select("Git");
        }
      } else if (reference) await git.click({ timeout: 7000 });
      else await select("Git");
      await button("Hide panel").waitFor({ timeout: 7000 });
      if (reference && !(await button("Ports").isVisible())) {
        const more = page
          .locator("[data-panel-hide]")
          .locator("..")
          .getByRole("button", { name: "More", exact: true })
          .last();
        await more.click({ timeout: 7000 });
        await page.getByRole("menuitem", { name: "Ports", exact: true }).click({ timeout: 7000 });
      } else await select("Ports");
    }
  } else if (client.current === "ports-actions") {
    await page.keyboard.press("Escape");
  }
  await (
    reference
      ? referenceThread(page, "Port 3000")
      : button(compact ? "Port 3000 localhost:3000 on desktop" : "Port 3000")
  ).waitFor({
    timeout: 7000,
  });
  await (
    reference ? referenceThread(page, "localhost:5173") : button("localhost:5173 Docs")
  ).waitFor({
    timeout: 7000,
  });
  if (scene === "ports-actions") {
    await select("Actions");
    await (
      reference
        ? referenceThread(page, "Copy link")
        : compact
          ? button("Copy link")
          : page.getByRole("menuitem", { name: "Copy link", exact: true })
    ).waitFor({
      timeout: 7000,
    });
  }
}
