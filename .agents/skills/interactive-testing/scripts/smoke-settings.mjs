import { join } from "node:path";
import assert from "node:assert/strict";

/**
 * Select the Close button of the active dialog whose accessible name contains
 * `heading`. Dialogs behind an inert ancestor (for example a first-launch
 * consent prompt under the settings overlay) are ignored, as are hidden or
 * disabled triggers. Self-contained so the renderer can evaluate it directly.
 */
export function findActiveDialogCloseButton(document, heading) {
  const wanted = String(heading).trim().toLowerCase();
  const accessibleName = (dialog) => {
    const ids = String(dialog.getAttribute("aria-labelledby") ?? "")
      .trim()
      .split(/\s+/)
      .filter(Boolean);
    const labelled = ids
      .map((id) => dialog.ownerDocument.getElementById(id)?.textContent ?? "")
      .join(" ")
      .trim();
    if (labelled) return labelled;
    const label = dialog.getAttribute("aria-label");
    if (label) return label.trim();
    const headingNode = dialog.querySelector("h1, h2, h3, [role='heading']");
    return headingNode?.textContent?.trim() ?? "";
  };
  for (const dialog of document.querySelectorAll('[role="dialog"]')) {
    if (dialog.ownerDocument !== document) continue;
    if (dialog.closest("[inert]") || dialog.getAttribute("aria-hidden") === "true") continue;
    if (!accessibleName(dialog).toLowerCase().includes(wanted)) continue;
    for (const button of dialog.querySelectorAll('button[aria-label="Close"]')) {
      if (button.closest("[inert]")) continue;
      if (button.matches(":disabled") || button.getAttribute("aria-disabled") === "true") continue;
      return button;
    }
  }
  return null;
}

export async function runSettingsScenario({
  client,
  evaluate,
  waitForValue,
  screenshot,
  outDir,
  mode,
  startMcpProbeFixture,
  skillsSectionDeepDive,
  mcpServersSectionDeepDive,
  pluginsSectionDeepDive,
}) {
  const mcpFixture = await startMcpProbeFixture();
  try {
    // Context is independent of whether the launcher already dismissed Welcome.
    await evaluate(
      client,
      `(async () => {
      const d = window.__poracodeDev;
      const app = d.stores.app.getState();
      const project = app.projects.find(candidate => candidate.id === "smoke-project");
      if (!project) throw new Error("Settings smoke fixture project is missing");
      window.__settingsSmokeOriginal = {
        servers: await (await d.loadMcpPersistence()).loadServers(),
        view: app.view,
      };
      app.openDraft(project.id);
    })()`,
      true,
    );

    const configuredMcpServers = [
      {
        id: "smoke-mcp-connected",
        name: "smoke-connected",
        description: "Deterministic MCP probe fixture",
        enabled: true,
        timeoutMs: 30_000,
        transport: { type: "http", url: `${mcpFixture.origin}/mcp`, headers: {} },
      },
      {
        id: "smoke-mcp-auth",
        name: "smoke-auth",
        description: "Deterministic OAuth challenge fixture",
        enabled: true,
        timeoutMs: 30_000,
        transport: { type: "http", url: `${mcpFixture.origin}/auth`, headers: {} },
      },
    ];
    await evaluate(
      client,
      `(async () => {
        const persistence = await window.__poracodeDev.loadMcpPersistence();
        const original = window.__settingsSmokeOriginal;
        await persistence.saveServers(${JSON.stringify(configuredMcpServers)}, original.servers);
        original.committed = true;
      })()`,
      true,
    );
    const sections = [
      "profile",
      "general",
      "audio",
      "appearance",
      "terminal",
      "threads",
      "git",
      "worktrees",
      "notifications",
      "ai",
      "search",
      "shortcuts",
      "remoteAccess",
      "remoteServers",
      "agentsGeneral",
      "skills",
      "mcpServers",
      "plugins",
      "browser",
      "usage",
      "archived",
      "experimental",
      "changelog",
      "about",
    ];
    let mcpListScreenshotPath;
    let mcpScreenshotPath;
    let mcpImportScreenshotPath;
    let pluginsScreenshotPath;
    let skillsScreenshotPath;
    let skillsImportScreenshotPath;
    let skillsImportDestinationsScreenshotPath;
    let skillsMarketplaceScreenshotPath;
    let skillsTargetsScreenshotPath;
    for (const section of sections) {
      await evaluate(
        client,
        `window.__poracodeDev.openSettings(${JSON.stringify(section)}); new Promise((resolve) => setTimeout(resolve, 200))`,
        true,
      );
      const state = await waitForValue(
        () =>
          evaluate(
            client,
            `(() => ({
            hasContent: Boolean(document.querySelector('[data-settings-scroll-area="true"]')),
            textLength: document.body.innerText.length,
            crash: /renderer crash|rendered more hooks/i.test(document.body.innerText),
          }))()`,
          ),
        (candidate) => candidate.hasContent && candidate.textLength > 0,
        `settings section ${section}`,
      );
      assert(
        state.hasContent && state.textLength > 0,
        `settings section ${section} did not render`,
      );
      assert(!state.crash, `settings section ${section} rendered a crash screen`);
      if (section === "experimental") {
        assert(
          await evaluate(
            client,
            `Boolean(document.querySelector('[data-settings-anchor="experimental.backend"] input[role="switch"]') && document.querySelector('[data-settings-anchor="experimental.frontend"] input[role="switch"]:disabled'))`,
          ),
          "experimental runtime options are missing or frontend is unexpectedly enabled",
        );
      }
      if (section === "skills") {
        await waitForValue(
          () =>
            evaluate(
              client,
              `(() => ({
              hasSearch: Boolean(document.querySelector('[aria-label="Search skills"]')),
              text: document.body.innerText,
            }))()`,
            ),
          (result) => result.hasSearch && (mode === "real" || result.text.includes("smoke-global")),
          "skills settings fixture",
        );
        if (mode === "mock") {
          ({
            skillsImportScreenshotPath,
            skillsImportDestinationsScreenshotPath,
            skillsMarketplaceScreenshotPath,
            skillsTargetsScreenshotPath,
          } = await skillsSectionDeepDive(client));
        }
        skillsScreenshotPath = join(outDir, "smoke-02-skills.png");
        await screenshot(client, skillsScreenshotPath);
      }
      if (section === "mcpServers") {
        if (mode === "mock") {
          ({ mcpListScreenshotPath, mcpScreenshotPath, mcpImportScreenshotPath } =
            await mcpServersSectionDeepDive(client, mcpFixture));
        }
      }
      if (section === "plugins") {
        ({ pluginsScreenshotPath } = await pluginsSectionDeepDive(client));
      }
    }
    const screenshotPath = join(outDir, "smoke-02-settings.png");
    await screenshot(client, screenshotPath);
    return {
      sections,
      screenshotPath,
      ...(mcpListScreenshotPath ? { mcpListScreenshotPath } : {}),
      ...(mcpScreenshotPath ? { mcpScreenshotPath } : {}),
      ...(mcpImportScreenshotPath ? { mcpImportScreenshotPath } : {}),
      ...(pluginsScreenshotPath ? { pluginsScreenshotPath } : {}),
      ...(skillsScreenshotPath ? { skillsScreenshotPath } : {}),
      ...(skillsImportScreenshotPath ? { skillsImportScreenshotPath } : {}),
      ...(skillsImportDestinationsScreenshotPath ? { skillsImportDestinationsScreenshotPath } : {}),
      ...(skillsMarketplaceScreenshotPath ? { skillsMarketplaceScreenshotPath } : {}),
      ...(skillsTargetsScreenshotPath ? { skillsTargetsScreenshotPath } : {}),
    };
  } finally {
    try {
      await evaluate(
        client,
        `(async () => {
        const d = window.__poracodeDev;
        const original = window.__settingsSmokeOriginal;
        d.closeSettings();
        if (original) {
          if (original.committed) {
            const persistence = await d.loadMcpPersistence();
            await persistence.saveServers(original.servers, await persistence.loadServers());
          }
          d.stores.app.setState({ view: original.view });
          delete window.__settingsSmokeOriginal;
        }
      })()`,
        true,
      );
    } finally {
      await mcpFixture.close();
    }
  }
}
