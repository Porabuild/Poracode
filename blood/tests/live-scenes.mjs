// How to reach each responsive scene in the seeded mock workspace, and what has
// to stay reachable there. Control names are shared with the React PWA.
import { isCompact } from "./responsive-check.mjs";
import { locate, press, stableFrame } from "./live-app.mjs";

export const THREAD = "Workspace review";
// The React PWA row nests file, terminal and git buttons, which join its name.
const THREAD_ROW = /^Workspace review(?: Files for .*)?$/u;
const COMPOSER = /^(?:Ask .+ anything|Send a message)/u;
const SEND = /^(?:Send message|Start voice input)$/u;
// The React PWA row nests a hide button, which joins its accessible name. The
// apostrophe is a wildcard because Playwright's selector parser rejects it.
export const WHATS_NEW = /^What.s New(?: Hide)?$/u;

const primaryModifier = async (page) =>
  (await page.evaluate(() => /Mac|iPhone|iPad/u.test(navigator.platform))) ? "Meta" : "Control";

export async function openThread(page) {
  await press(page, THREAD_ROW);
  // The React composer field has no accessible name, so wait on its button.
  await locate(page, "button", SEND).waitFor();
  await stableFrame(page);
}

export async function openSettings(page) {
  if (isCompact(page.viewportSize().width)) await press(page, "More");
  await press(page, "Settings");
  await locate(page, "button", "Return to app").waitFor();
  await stableFrame(page);
}

export async function openGit(page) {
  await openThread(page);
  if (isCompact(page.viewportSize().width)) {
    await press(page, "Thread actions");
    await press(page, "Git");
  } else {
    await page.keyboard.press((await primaryModifier(page)) + "+Shift+g");
  }
  // A clean tree shows no commit field in the React panel.
  await locate(page, "textbox", "Commit message")
    .or(locate(page, "button", /^Switch branch/u))
    .first()
    .waitFor();
  await stableFrame(page);
}

async function openEditor(page) {
  await openGit(page);
  await press(page, "Files", isCompact(page.viewportSize().width) ? "tab" : "button");
  await press(page, "hello.txt");
  if (!isCompact(page.viewportSize().width)) {
    await press(page, "Open fullscreen");
    await locate(page, "button", "Open fullscreen").waitFor({ state: "hidden" });
  }
  await locate(page, "textbox", "Edit file").waitFor();
  await stableFrame(page);
}

export async function openDialog(page) {
  if (isCompact(page.viewportSize().width)) await press(page, "More");
  await press(page, WHATS_NEW);
  await locate(page, "button", "Got it").waitFor();
  await stableFrame(page);
}

const button = (name, extra = {}) => ({ role: "button", name, ...extra });
const footer = (requirement) => ({ ...requirement, footer: true });

export const SCENES = {
  workspace: {
    reach: async () => {},
    desktopSidebar: true,
    primary: (compact) =>
      compact
        ? [footer(button("New thread")), footer(button("More"))]
        : [button("New thread"), footer(button("Settings"))],
  },
  thread: {
    reach: openThread,
    desktopSidebar: true,
    primary: (compact, { width }) => [
      footer({
        role: "textbox",
        name: COMPOSER,
        minWidth: compact ? Math.round(width * 0.6) : 300,
      }),
      footer(button(SEND)),
    ],
  },
  settings: {
    reach: openSettings,
    desktopSidebar: true,
    primary: (compact) =>
      compact
        ? [button("Return to app")]
        : [footer(button("Return to app")), { role: "textbox", name: "Search settings" }],
  },
  git: {
    reach: openGit,
    primary: () => [footer({ role: "textbox", name: "Commit message" }), footer(button("Commit"))],
  },
  editor: {
    reach: openEditor,
    primary: () => [{ role: "textbox", name: "Edit file" }, button("Save")],
  },
  dialog: {
    reach: openDialog,
    modal: true,
    primary: () => [footer(button("Got it")), button("Close")],
  },
};
export const SCENE_NAMES = Object.keys(SCENES);
