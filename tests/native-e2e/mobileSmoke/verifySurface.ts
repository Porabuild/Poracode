import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Browser, Page } from "playwright";
import type { OverlayOptions } from "sharp";
import { FIXTURE_THREAD_ID } from "../harness/labFixtures.ts";
import { startMobileSmokeSession, type MobileSmokeSession } from "./session.ts";
import { getMobileSmokeStage } from "./stages.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const DEFAULT_MAP_PATH = join(REPO_ROOT, "scripts/ui-surface-map.json");
const require = createRequire(import.meta.url);

export type ViewportName = "desktop" | "mobile";
export type ThemeName = "dark" | "light";

export interface ViewportSpec {
  readonly width: number;
  readonly height: number;
  readonly isMobile: boolean;
  readonly hasTouch: boolean;
}

export interface SurfaceDefinition {
  readonly id: string;
  readonly description: string;
  readonly wireLabStages: readonly string[];
  readonly openAction: "open-fixture-thread" | "open-settings" | "none";
  readonly expectedText?: string;
  readonly sourcePrefixes: readonly string[];
}

export interface SurfaceMapDocument {
  readonly version: number;
  readonly viewports: Record<ViewportName, ViewportSpec>;
  readonly surfaces: readonly SurfaceDefinition[];
}

export interface VerifySurfaceArgs {
  readonly list: boolean;
  readonly stages: readonly string[];
  readonly viewports: readonly ViewportName[];
  readonly themes: readonly ThemeName[];
  readonly outDir: string;
  readonly allowConsoleErrors: boolean;
}

export interface CaptureEvidence {
  readonly surfaceId: string;
  readonly theme: ThemeName;
  readonly viewport: ViewportName;
  readonly width: number;
  readonly height: number;
  readonly paired: boolean;
  readonly expectedTextMatched: boolean;
  readonly url: string;
  readonly textLength: number;
  readonly scrollWidth: number;
  readonly innerWidth: number;
  readonly overflowPx: number;
  readonly consoleErrors: readonly string[];
  readonly pageErrors: readonly string[];
  readonly serverErrors: readonly string[];
  readonly durationMs: number;
  readonly screenshotPath: string;
  readonly passed: boolean;
}

export function loadSurfaceMap(mapPath = DEFAULT_MAP_PATH): SurfaceMapDocument {
  return JSON.parse(readFileSync(mapPath, "utf8")) as SurfaceMapDocument;
}

export function parseVerifySurfaceArgs(argv: readonly string[]): VerifySurfaceArgs {
  let list = false;
  let stages: string[] = ["base"];
  let viewports: ViewportName[] = ["desktop", "mobile"];
  let themes: ThemeName[] = ["dark"];
  let outDir = join(REPO_ROOT, "tmp/verify-surface");
  let allowConsoleErrors = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === "--list") {
      list = true;
    } else if (arg === "--stage") {
      if (next === undefined || next.startsWith("--")) {
        throw new Error("Missing value for --stage.");
      }
      i += 1;
      stages = next
        .split(",")
        .map((part) => part.trim())
        .filter(Boolean);
      if (stages.length === 0) {
        throw new Error("--stage must specify at least one surface or stage id.");
      }
    } else if (arg === "--viewport") {
      if (next === undefined || next.startsWith("--")) {
        throw new Error("Missing value for --viewport.");
      }
      i += 1;
      const parsed = next
        .split(",")
        .map((part) => part.trim())
        .filter(Boolean);
      if (parsed.length === 0) {
        throw new Error("--viewport must specify desktop and/or mobile.");
      }
      for (const vp of parsed) {
        if (vp !== "desktop" && vp !== "mobile") {
          throw new Error(`Invalid --viewport value "${vp}". Expected desktop or mobile.`);
        }
      }
      viewports = parsed as ViewportName[];
    } else if (arg === "--theme") {
      if (next === undefined || next.startsWith("--")) {
        throw new Error("Missing value for --theme.");
      }
      i += 1;
      const parsed = next
        .split(",")
        .map((part) => part.trim())
        .filter(Boolean);
      if (parsed.length === 0) {
        throw new Error("--theme must specify dark and/or light.");
      }
      for (const theme of parsed) {
        if (theme !== "dark" && theme !== "light") {
          throw new Error(`Invalid --theme value "${theme}". Expected dark or light.`);
        }
      }
      themes = parsed as ThemeName[];
    } else if (arg === "--out") {
      if (next === undefined || next.startsWith("--")) {
        throw new Error("Missing value for --out.");
      }
      i += 1;
      outDir = resolve(REPO_ROOT, next);
    } else if (arg === "--allow-console-errors") {
      allowConsoleErrors = true;
    } else {
      throw new Error(`Unknown flag "${arg ?? ""}".`);
    }
  }

  return { list, stages, viewports, themes, outDir, allowConsoleErrors };
}

export function selectSurfacesForChangedFiles(
  changedFiles: readonly string[],
  surfaceMap: SurfaceMapDocument,
): SurfaceDefinition[] {
  const normalized = changedFiles.map((file) => file.replaceAll("\\", "/"));
  const matched = surfaceMap.surfaces.filter((surface) =>
    surface.sourcePrefixes.some((prefix) => normalized.some((file) => file.startsWith(prefix))),
  );
  if (matched.length > 0) return matched;
  const fallback = surfaceMap.surfaces.find((surface) => surface.id === "base");
  return fallback ? [fallback] : [];
}

function getChangedRepoFiles(): string[] {
  try {
    const status = execFileSync("git", ["status", "--porcelain"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    });
    const files = new Set<string>();
    for (const line of status.split(/\r?\n/u)) {
      if (line.length < 4) continue;
      const entry = line.slice(3).trim();
      const target = entry.includes(" -> ") ? entry.split(" -> ").at(-1)! : entry;
      if (target) files.add(target);
    }
    if (files.size > 0) return [...files];
    const diff = execFileSync("git", ["diff", "--name-only", "HEAD~1..HEAD"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    });
    return diff
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

async function allocateFreePort(): Promise<number> {
  return await new Promise<number>((resolvePort, reject) => {
    const server = createServer();
    server.unref();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close();
        reject(new Error("Failed to allocate an ephemeral TCP port."));
        return;
      }
      const { port } = address;
      server.close((error) => {
        if (error) reject(error);
        else resolvePort(port);
      });
    });
  });
}

async function waitForHttpReady(url: string, timeoutMs = 45_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url);
      if (response.ok) return;
      lastError = new Error(`HTTP ${response.status}`);
    } catch (error) {
      lastError = error;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(
    `Timed out waiting for ${url} (${lastError instanceof Error ? lastError.message : String(lastError)})`,
  );
}

async function startViteWebServer(port: number): Promise<ChildProcess> {
  const viteBin = join(dirname(require.resolve("vite/package.json")), "bin/vite.js");
  const child = spawn(
    process.execPath,
    [viteBin, "--host", "127.0.0.1", "--port", String(port), "--strictPort"],
    {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        PORACODE_BUILD_TARGET: "web",
        PORACODE_DEV_SERVER_PORT: String(port),
      },
      // Ignore stdout so Vite request logs cannot fill the OS pipe buffer on multi-surface runs.
      stdio: ["ignore", "ignore", "pipe"],
      windowsHide: true,
    },
  );
  child.stderr?.on("data", (chunk: Buffer) => {
    const text = chunk.toString("utf8").trim();
    if (text) process.stderr.write(`[vite] ${text}\n`);
  });
  let settled = false;
  const earlyExit = new Promise<never>((_, reject) => {
    child.once("error", (err) => {
      if (!settled) reject(new Error(`Vite failed to start: ${err.message}`));
    });
    child.once("exit", (code, signal) => {
      if (!settled) {
        reject(new Error(`Vite exited before becoming ready (code=${code}, signal=${signal}).`));
      }
    });
  });
  try {
    await Promise.race([waitForHttpReady(`http://127.0.0.1:${port}/`), earlyExit]);
    settled = true;
    return child;
  } catch (error) {
    settled = true;
    await stopChildProcess(child);
    throw error;
  }
}

async function stopChildProcess(child: ChildProcess | null): Promise<void> {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGTERM");
  await new Promise<void>((resolveExit) => {
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // Ignore already-exited process.
      }
      resolveExit();
    }, 3_000);
    timer.unref();
    child.once("exit", () => {
      clearTimeout(timer);
      resolveExit();
    });
  });
}

async function waitForPairedWorkspace(page: Page, timeoutMs = 25_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ready = await page.evaluate(() => {
      const text = (document.body.innerText ?? "").trim();
      const stillPairing = /Connecting to host|Pair with a Poracode host/i.test(text);
      const hasWorkspace =
        text.length > 40 &&
        !stillPairing &&
        (document.querySelector(
          '[data-testid], [role="main"], main, textarea, [contenteditable]',
        ) !== null ||
          document.querySelectorAll("button").length >= 3);
      return hasWorkspace;
    });
    if (ready) return true;
    await page.waitForTimeout(250);
  }
  return false;
}

async function performOpenAction(
  page: Page,
  action: SurfaceDefinition["openAction"],
): Promise<void> {
  if (action === "none") return;
  if (action === "open-settings") {
    await dismissTransientPrompts(page);
    const opened = await page.evaluate(() => {
      const dev = (window as unknown as { __poracodeDev?: { openSettings?: (s?: string) => void } })
        .__poracodeDev;
      if (typeof dev?.openSettings === "function") {
        dev.openSettings("general");
        return true;
      }
      const candidates = [...document.querySelectorAll<HTMLElement>("button, [role='button'], a")];
      const btn = candidates.find((el) => {
        const label = `${el.getAttribute("aria-label") ?? ""} ${el.getAttribute("title") ?? ""} ${el.innerText ?? ""}`;
        return /\bSettings\b/i.test(label);
      });
      if (btn) {
        btn.click();
        return true;
      }
      return false;
    });
    if (!opened) {
      await page.keyboard.press(process.platform === "darwin" ? "Meta+Comma" : "Control+Comma");
    }
    await page.waitForTimeout(500);
    return;
  }
  if (action === "open-fixture-thread") {
    const clicked = await page.evaluate((threadId: string) => {
      const byAttr = document.querySelector<HTMLElement>(
        `[data-thread-id="${threadId}"], [data-testid="thread-item-${threadId}"]`,
      );
      if (byAttr) {
        byAttr.click();
        return true;
      }
      const candidates = [...document.querySelectorAll<HTMLElement>("button, [role='button'], a")];
      const exactFixture = candidates.find((el) => /Fixture thread/i.test(el.innerText ?? ""));
      if (exactFixture) {
        exactFixture.click();
        return true;
      }
      const fallbackRow = candidates.find((el) => {
        const text = (el.innerText ?? "").trim();
        return text.length > 0 && !/new thread/i.test(text) && /fixture|wirelab/i.test(text);
      });
      if (fallbackRow) {
        fallbackRow.click();
        return true;
      }
      return false;
    }, FIXTURE_THREAD_ID);
    if (clicked) await page.waitForTimeout(700);
  }
}

async function dismissTransientPrompts(page: Page): Promise<void> {
  const dismissed = await page.evaluate(() => {
    const buttons = [...document.querySelectorAll<HTMLButtonElement>("button")];
    const noThanks = buttons.find((btn) => (btn.innerText ?? "").trim() === "No thanks");
    if (noThanks) {
      noThanks.click();
      return true;
    }
    return false;
  });
  if (dismissed) await page.waitForTimeout(250);
}

async function stitchComparisonImage(
  captures: readonly CaptureEvidence[],
  outputPath: string,
): Promise<string | null> {
  if (captures.length < 2) return null;
  const { default: sharp } = await import("sharp");
  const headerHeight = 36;
  const gap = 16;
  const padding = 16;
  const metas = await Promise.all(
    captures.map(async (capture) => ({
      capture,
      meta: await sharp(capture.screenshotPath).metadata(),
    })),
  );
  const maxHeight = Math.max(...metas.map((item) => item.meta.height ?? item.capture.height));
  const totalWidth =
    padding * 2 +
    metas.reduce((sum, item) => sum + (item.meta.width ?? item.capture.width), 0) +
    gap * (metas.length - 1);
  const totalHeight = padding * 2 + headerHeight + maxHeight;

  const composites: OverlayOptions[] = [];
  let cursorX = padding;
  for (const { capture, meta } of metas) {
    const w = meta.width ?? capture.width;
    const label = `${capture.surfaceId} · ${capture.viewport} (${w}x${meta.height ?? capture.height}) · ${capture.theme} · ${capture.passed ? "PASS" : "FAIL"}`;
    const badgeColor = capture.passed ? "#16a34a" : "#dc2626";
    const svg = Buffer.from(
      `<svg width="${w}" height="${headerHeight}" xmlns="http://www.w3.org/2000/svg">` +
        `<rect width="100%" height="100%" rx="6" fill="#18181b"/>` +
        `<circle cx="14" cy="18" r="5" fill="${badgeColor}"/>` +
        `<text x="28" y="23" fill="#f4f4f5" font-family="ui-sans-serif,system-ui,sans-serif" font-size="13" font-weight="600">${label.replaceAll("&", "&amp;").replaceAll("<", "&lt;")}</text>` +
        `</svg>`,
    );
    composites.push({ input: svg, left: cursorX, top: padding });
    composites.push({
      input: capture.screenshotPath,
      left: cursorX,
      top: padding + headerHeight,
    });
    cursorX += w + gap;
  }

  await sharp({
    create: {
      width: totalWidth,
      height: totalHeight,
      channels: 4,
      background: { r: 9, g: 9, b: 11, alpha: 1 },
    },
  })
    .composite(composites)
    .png()
    .toFile(outputPath);

  return outputPath;
}

async function captureSurface(
  browser: Browser,
  session: MobileSmokeSession,
  surface: SurfaceDefinition,
  theme: ThemeName,
  viewportName: ViewportName,
  viewport: ViewportSpec,
  outDir: string,
  allowConsoleErrors: boolean,
): Promise<CaptureEvidence> {
  const startedAt = Date.now();
  await session.resetToBase();
  for (const stageId of surface.wireLabStages) {
    if (stageId === "base") continue;
    await session.applyStage(stageId);
  }

  const pairing = session.mintPairingUrls("primary");
  const context = await browser.newContext({
    viewport: { width: viewport.width, height: viewport.height },
    isMobile: viewport.isMobile,
    hasTouch: viewport.hasTouch,
    colorScheme: theme,
    deviceScaleFactor: 1,
  });

  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  const serverErrors: string[] = [];

  try {
    await context.addInitScript((selectedTheme: ThemeName) => {
      try {
        document.documentElement.setAttribute("data-theme", selectedTheme);
        localStorage.setItem("poracode:theme-mode", selectedTheme);
      } catch {
        // Ignore storage errors before document init.
      }
    }, theme);

    const page = await context.newPage();
    page.on("console", (message) => {
      if (message.type() === "error") consoleErrors.push(message.text());
    });
    page.on("pageerror", (error) => {
      pageErrors.push(error.message);
    });
    page.on("response", (response) => {
      if (response.status() >= 500) {
        serverErrors.push(`${response.status()} ${response.url()}`);
      }
    });

    await page.goto(pairing.pwaUrl, { waitUntil: "domcontentloaded", timeout: 30_000 });
    const paired = await waitForPairedWorkspace(page);
    await page.evaluate((selectedTheme: ThemeName) => {
      document.documentElement.setAttribute("data-theme", selectedTheme);
    }, theme);
    await performOpenAction(page, surface.openAction);
    await dismissTransientPrompts(page);
    if (surface.expectedText) {
      await page
        .waitForFunction(
          (needle: string) => (document.body.innerText ?? "").includes(needle),
          surface.expectedText,
          { timeout: 6_000 },
        )
        .catch(() => undefined);
    }
    await page.waitForTimeout(350);

    const metrics = await page.evaluate((needle: string | undefined) => {
      const bodyText = (document.body.innerText ?? "").trim();
      return {
        textLength: bodyText.length,
        expectedTextMatched: needle ? bodyText.includes(needle) : true,
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
      };
    }, surface.expectedText);

    const overflowPx = Math.max(0, metrics.scrollWidth - metrics.innerWidth);
    const screenshotPath = join(outDir, `${surface.id}-${theme}-${viewportName}.png`);
    await page.screenshot({ path: screenshotPath, fullPage: false });

    const passed =
      paired &&
      metrics.expectedTextMatched &&
      pageErrors.length === 0 &&
      serverErrors.length === 0 &&
      (allowConsoleErrors || consoleErrors.length === 0) &&
      overflowPx <= 2;

    return {
      surfaceId: surface.id,
      theme,
      viewport: viewportName,
      width: viewport.width,
      height: viewport.height,
      paired,
      expectedTextMatched: metrics.expectedTextMatched,
      url: page.url(),
      textLength: metrics.textLength,
      scrollWidth: metrics.scrollWidth,
      innerWidth: metrics.innerWidth,
      overflowPx,
      consoleErrors,
      pageErrors,
      serverErrors,
      durationMs: Date.now() - startedAt,
      screenshotPath,
      passed,
    };
  } finally {
    await context.close();
  }
}

export async function runVerifySurface(argv: readonly string[]): Promise<number> {
  const surfaceMap = loadSurfaceMap();
  const args = parseVerifySurfaceArgs(argv);

  if (args.list) {
    process.stdout.write("Available UI verification surfaces (scripts/ui-surface-map.json):\n");
    for (const surface of surfaceMap.surfaces) {
      process.stdout.write(
        `  ${surface.id.padEnd(16)} [${surface.wireLabStages.join(" -> ")}] ${surface.description}\n`,
      );
    }
    return 0;
  }

  let selectedSurfaces: SurfaceDefinition[];
  if (args.stages.length === 1 && args.stages[0] === "changed") {
    selectedSurfaces = selectSurfacesForChangedFiles(getChangedRepoFiles(), surfaceMap);
  } else {
    selectedSurfaces = [];
    for (const stageId of args.stages) {
      const surface = surfaceMap.surfaces.find((entry) => entry.id === stageId);
      if (!surface) {
        if (!getMobileSmokeStage(stageId)) {
          throw new Error(`Unknown surface "${stageId}". Run with --list to see mapped surfaces.`);
        }
        selectedSurfaces.push({
          id: stageId,
          description: `Ad-hoc WireLab stage "${stageId}"`,
          wireLabStages: ["base", stageId],
          openAction: "open-fixture-thread",
          sourcePrefixes: [],
        });
      } else {
        selectedSurfaces.push(surface);
      }
    }
  }

  mkdirSync(args.outDir, { recursive: true });
  const { chromium } = await import("playwright");
  const pwaPort = await allocateFreePort();
  let viteChild: ChildProcess | null = null;
  let session: MobileSmokeSession | null = null;
  let browser: Browser | null = null;
  let tearingDown = false;
  const teardown = async () => {
    if (tearingDown) return;
    tearingDown = true;
    await browser?.close().catch(() => undefined);
    await session?.stop().catch(() => undefined);
    await stopChildProcess(viteChild);
  };
  const onSignal = () => {
    void teardown().finally(() => {
      process.exit(130);
    });
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  try {
    process.stdout.write(
      `[verify:surface] Starting WireLab + Vite web client on http://127.0.0.1:${pwaPort} ...\n`,
    );
    viteChild = await startViteWebServer(pwaPort);
    session = await startMobileSmokeSession({ hostPort: 0, controlPort: 0, pwaPort });
    browser = await chromium.launch({ headless: true });

    const captures: CaptureEvidence[] = [];
    const combinedImages: string[] = [];

    for (const surface of selectedSurfaces) {
      for (const theme of args.themes) {
        const group: CaptureEvidence[] = [];
        for (const viewportName of args.viewports) {
          const evidence = await captureSurface(
            browser,
            session,
            surface,
            theme,
            viewportName,
            surfaceMap.viewports[viewportName],
            args.outDir,
            args.allowConsoleErrors,
          );
          captures.push(evidence);
          group.push(evidence);
          process.stdout.write(
            `[verify:surface] ${evidence.passed ? "PASS" : "FAIL"} ${surface.id} (${theme}, ${viewportName}) ` +
              `paired=${evidence.paired} overflow=${evidence.overflowPx}px ` +
              `consoleErr=${evidence.consoleErrors.length} pageErr=${evidence.pageErrors.length} (${evidence.durationMs}ms)\n`,
          );
        }
        if (group.length >= 2) {
          const stitchedPath = join(args.outDir, `${surface.id}-${theme}-combined.png`);
          const stitched = await stitchComparisonImage(group, stitchedPath);
          if (stitched) combinedImages.push(stitched);
        }
      }
    }

    const reportPath = join(args.outDir, "report.json");
    const allPassed = captures.length > 0 && captures.every((item) => item.passed);
    writeFileSync(
      reportPath,
      `${JSON.stringify(
        {
          generatedAt: new Date().toISOString(),
          allPassed,
          surfaces: selectedSurfaces.map((s) => s.id),
          combinedImages,
          captures,
        },
        null,
        2,
      )}\n`,
      "utf8",
    );
    process.stdout.write(`[verify:surface] Evidence report written to ${reportPath}\n`);
    return allPassed ? 0 : 1;
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    await teardown();
  }
}

const isDirectRun =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isDirectRun) {
  runVerifySurface(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error: unknown) => {
      process.stderr.write(
        `${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
      );
      process.exitCode = 1;
    });
}
