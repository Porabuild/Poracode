import assert from "node:assert/strict";
import { test } from "node:test";
import { chromium } from "playwright";
import { toBuffer } from "qrcode";
import { openWeb, waitForSurface } from "./web.mjs";
import { standalone } from "./host.mjs";

const scanLabel = "Scan the desktop pairing code with the camera";
const byName = (page, name, role = "button") =>
  page.getByRole(role, { name, exact: true }).filter({ visible: true }).first();
async function tap(node) {
  const page = node.page();
  await node.waitFor();
  const rect = await node.boundingBox();
  assert.ok(rect && rect.width && rect.height);
  await page.mouse.click(rect.x + rect.width / 2, rect.y + rect.height / 2);
}
async function message(page, needle) {
  await page.waitForFunction(
    (text) =>
      [...document.querySelectorAll(".semantic-text,[role=alert]")].some((n) =>
        n.textContent.includes(text),
      ),
    needle,
  );
}
async function sample(page, width = 390, camera = "blocked") {
  page.setDefaultTimeout(7500);
  await page.setViewportSize({ width, height: 844 });
  await page.addInitScript((kind) => {
    window.openedCamera = 0;
    window.stoppedCamera = 0;
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        async enumerateDevices() {
          return [];
        },
        async getUserMedia() {
          window.openedCamera++;
          throw new DOMException("", "NotAllowedError");
        },
      },
    });
    Object.defineProperty(window, "BarcodeDetector", { configurable: true, value: undefined });
    if (kind === "insecure") Object.defineProperty(window, "isSecureContext", { value: false });
    if (kind === "unavailable")
      Object.defineProperty(navigator, "mediaDevices", { value: undefined });
    if (kind === "absent")
      navigator.mediaDevices.getUserMedia = async () => {
        throw new DOMException("", "NotFoundError");
      };
  }, camera);
}

await test("compact pairing is led by the scan card even without a camera, then offers camera fallback, manual input and dismissal", async () => {
  await openWeb(async (browser, endpoint) => {
    const page = await browser.newPage({ serviceWorkers: "block" });
    await sample(page);
    const requests = [];
    page.on("request", (r) => {
      if (new URL(r.url()).pathname.startsWith("/api/")) requests.push(r.method());
    });
    await page.goto(endpoint);
    await waitForSurface(page);
    const scan = byName(page, scanLabel);
    const manual = byName(page, "Other ways to connect");
    const link = byName(page, "Pairing URL", "textbox");
    await scan.waitFor();
    await byName(page, "Poracode", "heading").waitFor();
    assert.equal(await manual.getAttribute("aria-expanded"), "false");
    assert.equal(await link.count(), 0);
    assert.equal(await page.evaluate(() => window.openedCamera), 0);
    await tap(scan);
    await message(page, "Camera access blocked");
    assert.equal(await page.evaluate(() => window.openedCamera), 1);
    await byName(page, "Choose a photo").waitFor();
    await tap(byName(page, "Paste pairing link"));
    await link.waitFor();
    const sheet = byName(page, "Other ways to connect", "dialog");
    await sheet.getByRole("textbox", { name: "Pairing URL", exact: true }).waitFor();
    await link.fill("invalid");
    await tap(byName(page, "Connect"));
    await message(page, "Enter the pairing URL shown on your desktop.");
    assert.match(
      await page.getByRole("alert").textContent(),
      /Enter the pairing URL shown on your desktop\./u,
    );
    assert.deepEqual(requests, []);
    await page.keyboard.press("Escape");
    await link.waitFor({ state: "hidden" });
    await sheet.waitFor({ state: "detached" });
    await scan.waitFor();
    await page.setViewportSize({ width: 768, height: 844 });
    await link.waitFor();
    assert.equal(await scan.count(), 0);
    assert.equal(await page.getByLabel("QR Code").count(), 0);
  });
});

await test("a photo decoded by kodaqr pairs with an isolated owner without camera access or saving credentials", async () => {
  await standalone(
    async ({ link, url }) => {
      const browser = await chromium.launch();
      try {
        const page = await browser.newPage({
          serviceWorkers: "block",
          hasTouch: true,
          deviceScaleFactor: 3,
        });
        await sample(page);
        const failures = [],
          grants = [];
        page.on("pageerror", (err) => failures.push(err.name));
        page.on("request", (r) => {
          if (new URL(r.url()).pathname === "/oauth/token") grants.push(r.method());
        });
        await page.goto(url);
        await waitForSurface(page);
        const picker = page.getByLabel("QR Code", { exact: true });
        await picker.waitFor({ state: "attached" });
        assert.equal(await picker.getAttribute("capture"), null);
        async function pick(text) {
          const buffer = await toBuffer(text, {
            type: "png",
            errorCorrectionLevel: "M",
            margin: 4,
            scale: 7,
          });
          await picker.setInputFiles({ name: "qr.png", mimeType: "image/png", buffer });
        }
        await pick("https://example.test/other");
        await message(page, "No Poracode pairing QR code found.");
        assert.equal(await picker.inputValue(), "");
        assert.deepEqual(grants, []);
        await pick(link);
        await byName(page, "Fork smoke source").waitFor();
        assert.equal(await page.evaluate(() => window.openedCamera), 0);
        assert.deepEqual(grants, ["POST"]);
        const leaked = await page.evaluate(
          (value) =>
            [
              location.href,
              document.body.innerText,
              JSON.stringify(localStorage),
              JSON.stringify(sessionStorage),
            ].some((raw) => raw.includes(value)),
          new URLSearchParams(new URL(link).hash.slice(1)).get("token"),
        );
        assert.equal(leaked, false);
        assert.deepEqual(failures, []);
      } finally {
        await browser.close();
      }
    },
    { seedAgent: true, seedTools: true },
  );
});

for (const mode of ["desktop", "manual", "pasted URL", "camera"]) {
  await test(
    "one " +
      mode +
      " gesture uses exactly one owner grant and leaves no live camera after the handshake",
    async () => {
      await standalone(
        async ({ link, url }) => {
          const browser = await chromium.launch();
          try {
            const page = await browser.newPage({
              serviceWorkers: "block",
              hasTouch: mode === "desktop",
            });
            await sample(page, mode === "desktop" ? 1280 : 390);
            let grants = 0;
            page.on("request", (r) => {
              if (new URL(r.url()).pathname === "/oauth/token") grants++;
            });
            await page.goto(url);
            await waitForSurface(page);
            if (mode === "camera") {
              // Configure the mocked media device after the default no-access
              // fixture is installed, before the first scanner gesture.
              await page.evaluate((value) => {
                window.decoded = 0;
                const media = document.createElement("canvas");
                media.width = 320;
                media.height = 220;
                const ink = media.getContext("2d");
                navigator.mediaDevices.getUserMedia = async (options) => {
                  if (options.audio !== false || options.video?.facingMode?.ideal !== "environment")
                    throw Error("Unexpected media request");
                  window.openedCamera++;
                  const stream = media.captureStream(0);
                  for (const track of stream.getTracks()) {
                    // A canvas only sends frames painted after capture starts.
                    // Paint while the consumer owns the track, just as a
                    // camera would deliver video until stopped.
                    let frame = 0;
                    const paint = () => {
                      if (track.readyState !== "live") return;
                      ink.fillStyle = frame++ % 2 === 0 ? "#fff" : "#eee";
                      ink.fillRect(0, 0, media.width, media.height);
                      track.requestFrame();
                      requestAnimationFrame(paint);
                    };
                    requestAnimationFrame(paint);
                    const stop = track.stop.bind(track);
                    track.stop = () => {
                      window.stoppedCamera++;
                      stop();
                    };
                  }
                  return stream;
                };
                Object.defineProperty(window, "BarcodeDetector", {
                  value: class {
                    async detect(video) {
                      if (
                        video.readyState < 2 ||
                        video.videoWidth !== 320 ||
                        video.videoHeight !== 220
                      )
                        throw Error("Missing video frame");
                      window.decoded++;
                      return [{ rawValue: window.decoded === 1 ? "unrelated" : value }];
                    }
                  },
                });
              }, link);
            }
            if (mode === "camera") await tap(byName(page, scanLabel));
            if (mode === "pasted URL") {
              await tap(byName(page, "Other ways to connect"));
              const field = byName(page, "Pairing URL", "textbox");
              await field.fill(link);
              assert.equal(grants, 0);
              await tap(byName(page, "Connect"));
            }
            if (mode === "manual") {
              await tap(byName(page, "Other ways to connect"));
              await byName(page, "Server base URL", "textbox").fill(url);
              const password = page.locator('input[type="password"]').first();
              await password.focus();
              const token = new URLSearchParams(new URL(link).hash.slice(1)).get("token");
              await page.keyboard.insertText(token);
              await page.waitForFunction(() =>
                document.querySelector('input[type="password"]')?.value.startsWith("•"),
              );
              assert.equal((await password.inputValue()).includes(token), false);
              await page.keyboard.press("Enter");
            }
            if (mode === "desktop") {
              const field = byName(page, "Pairing URL", "textbox");
              await field.fill(link);
              assert.equal(await byName(page, scanLabel).count(), 0);
              await field.press("Enter");
            }
            await byName(page, "Fork smoke source").waitFor();
            assert.equal(grants, 1);
            assert.equal(await page.locator("video.pair-preview").count(), 0);
            if (mode === "camera")
              assert.deepEqual(
                await page.evaluate(() => [
                  window.openedCamera,
                  window.decoded,
                  window.stoppedCamera,
                ]),
                [1, 2, 1],
              );
          } finally {
            await browser.close();
          }
        },
        { seedAgent: true, seedTools: true },
      );
    },
  );
}

await test("an unavailable or insecure camera never opens the drawer until the user chooses the paste path", async () => {
  await openWeb(async (browser, endpoint) => {
    for (const mode of ["absent", "insecure", "unavailable"]) {
      const page = await browser.newPage({ serviceWorkers: "block" });
      await sample(page, 390, mode);
      await page.goto(endpoint);
      await waitForSurface(page);
      const scan = byName(page, scanLabel);
      await scan.waitFor();
      assert.equal(
        await byName(page, "Other ways to connect").getAttribute("aria-expanded"),
        "false",
      );
      const field = byName(page, "Pairing URL", "textbox");
      assert.equal(await field.count(), 0);
      assert.equal(await page.evaluate(() => window.openedCamera), 0);
      if (mode !== "unavailable") {
        await tap(scan);
        await message(
          page,
          mode === "insecure" ? "Scanning needs a secure connection" : "No camera found",
        );
        await tap(byName(page, "Paste pairing link"));
      } else await tap(byName(page, "Other ways to connect"));
      await field.waitFor();
      assert.equal(await page.evaluate(() => window.openedCamera), 0);
      await page.close();
    }
  });
});
