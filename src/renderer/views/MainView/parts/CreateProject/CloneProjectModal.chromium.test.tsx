import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";
import "@/renderer/tailwind.css";

const mocks = vi.hoisted(() => ({
  repos: Promise.withResolvers<{ repos: unknown[] }>(),
}));

vi.mock("@/renderer/bridge", () => ({
  readBridge: () => ({
    platform: "darwin",
    listWslDistros: async () => [],
    ghListAccounts: async () => ({
      accounts: [{ host: "github.com", login: "poracode", active: true }],
    }),
    ghListRepos: () => mocks.repos.promise,
  }),
  isWindows: () => false,
}));
vi.mock("@/renderer/actions/projectActions", () => ({
  loadHomeScopeLocation: async () => ({ kind: "posix", path: "/Users/me" }),
}));
vi.mock("@/renderer/actions/createProjectActions", () => ({
  resolveRuntimeContextLocation: async () => ({ kind: "posix", path: "/Users/me" }),
  resolveMachineHomeLocation: async () => ({ kind: "posix", path: "/Users/me" }),
  commitCloneProject: async () => {
    throw new Error("fatal: could not read from remote repository. ".repeat(12));
  },
  commitRemoteCloneProject: async () => undefined,
}));

import { usePanelStore } from "@/renderer/state/panelStore";
import { CloneProjectModal } from "./CloneProjectModal";

const REPOS = Array.from({ length: 30 }, (_, index) => ({
  nameWithOwner: `acme/repo-${index}`,
  owner: "acme",
  name: `repo-${index}`,
  description: "",
  isPrivate: false,
  isFork: false,
  sshUrl: `git@github.com:acme/repo-${index}.git`,
  httpsUrl: `https://github.com/acme/repo-${index}.git`,
  pushedAt: null,
}));

async function useViewport(width: number, height: number) {
  const { page } = (await import("vitest/browser")) as unknown as {
    page: { viewport: (width: number, height: number) => Promise<void> };
  };
  await page.viewport(width, height);
}

beforeEach(async () => {
  mocks.repos = Promise.withResolvers<{ repos: unknown[] }>();
  await useViewport(1200, 900);
  usePanelStore.getState().openCloneProjectModal();
});

afterEach(() => {
  cleanup();
  document.documentElement.removeAttribute("data-compact-layout");
  usePanelStore.setState({ cloneProjectModalOpen: false });
});

function layout() {
  const box = (element: Element) => {
    const { top, height } = element.getBoundingClientRect();
    return { top: Math.round(top), height: Math.round(height) };
  };
  return {
    dialog: box(screen.getByRole("dialog")),
    folderName: box(screen.getByLabelText("Folder name")),
  };
}

// 600px is a narrow desktop window: Electron never enters the compact layout.
it.each([1200, 600])("keeps the dialog and its fields in place at %i px wide", async (width) => {
  await useViewport(width, 900);
  render(<CloneProjectModal />);
  await screen.findByRole("status", { name: "Loading…" });
  // Let the dialog's enter animation finish before taking the baseline.
  await waitFor(() => expect(screen.getByRole("dialog").getBoundingClientRect().height).toBe(640));
  // The loader itself animates forever, so only finite animations are awaited.
  await Promise.all(
    document
      .getAnimations()
      .filter((animation) => animation.effect?.getComputedTiming().endTime !== Infinity)
      .map((animation) => animation.finished.catch(() => {})),
  );
  const baseline = layout();

  mocks.repos.resolve({ repos: REPOS });
  await screen.findByText("acme/repo-0");
  expect(layout()).toEqual(baseline);

  const search = screen.getByRole("searchbox", { name: "Search repositories" });
  fireEvent.change(search, { target: { value: "nothing" } });
  await screen.findByText("No matches.");
  expect(layout()).toEqual(baseline);
  fireEvent.change(search, { target: { value: "" } });

  fireEvent.click(screen.getByRole("tab", { name: "Clone URL" }));
  await screen.findByLabelText("Repository URL");
  expect(layout()).toEqual(baseline);

  fireEvent.click(screen.getByRole("tab", { name: "GitHub" }));
  fireEvent.click(await screen.findByText("acme/repo-0"));
  await waitFor(() => expect(screen.getByRole("button", { name: "Clone" })).toBeEnabled());
  fireEvent.click(screen.getByRole("button", { name: "Clone" }));
  await screen.findByRole("alert");
  expect(layout()).toEqual(baseline);
});

it("fits a phone-width compact layout without sideways overflow", async () => {
  await useViewport(390, 780);
  document.documentElement.setAttribute("data-compact-layout", "");
  mocks.repos.resolve({ repos: REPOS });
  render(<CloneProjectModal />);

  const row = await screen.findByText("acme/repo-0");
  const dialog = screen.getByRole("dialog");
  await waitFor(() => expect(dialog.getBoundingClientRect().width).toBe(390));
  const body = dialog.querySelector(".modal__body")!;
  expect(body.scrollWidth).toBeLessThanOrEqual(body.clientWidth);
  expect(row.closest("button")!.getBoundingClientRect().height).toBeGreaterThan(30);
  // The footer stays on screen; the body scrolls when the fields do not fit.
  const clone = screen.getByRole("button", { name: "Clone" }).getBoundingClientRect();
  expect(clone.bottom).toBeLessThanOrEqual(780);
});
