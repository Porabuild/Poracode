// @vitest-environment jsdom

import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useAppStore } from "@/renderer/state/appStore";
import { usePanelStore } from "@/renderer/state/panelStore";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";
import { DesktopFontAccessPrompt } from "./DesktopFontAccessPrompt";

const layout = vi.hoisted(() => ({ compact: false }));
vi.mock("@/renderer/adaptiveLayout", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/renderer/adaptiveLayout")>()),
  useCompactLayout: () => layout.compact,
}));

const fontMocks = vi.hoisted(() => ({
  supported: true,
  listFonts: vi.fn<() => Promise<string[]>>(),
  queryPermission: vi.fn<() => Promise<PermissionState | null>>(),
}));

vi.mock("./localFontAccess", async () => {
  const actual = await vi.importActual<typeof import("./localFontAccess")>("./localFontAccess");
  return {
    ...actual,
    supportsDesktopFontAccess: () => fontMocks.supported,
    queryDesktopFontPermission: fontMocks.queryPermission,
  };
});

vi.mock("@/renderer/components/terminal/terminalFonts", () => ({
  listInstalledFontFamilies: fontMocks.listFonts,
  queryInstalledFontPermission: vi.fn<() => Promise<PermissionState | null>>(),
}));

describe("DesktopFontAccessPrompt", () => {
  beforeEach(() => {
    layout.compact = false;
    fontMocks.supported = true;
    fontMocks.listFonts.mockReset();
    fontMocks.listFonts.mockResolvedValue(["Menlo"]);
    fontMocks.queryPermission.mockReset();
    fontMocks.queryPermission.mockResolvedValue("prompt");
    useAppStore.setState({ view: { kind: "home" } });
    useSharedSettings.setState({ terminalFontFamily: "" });
    localStorage.clear();
    usePanelStore.setState({
      settingsOpen: false,
      settingsSection: null,
      settingsAnchor: null,
      mobileUtilityPage: null,
    });
  });

  it("asks without blocking the app and requests font access from the primary gesture", async () => {
    render(
      <>
        <button type="button">Keep working</button>
        <DesktopFontAccessPrompt />
      </>,
    );
    const keepWorking = screen.getByRole("button", { name: "Keep working" });
    keepWorking.focus();

    const prompt = await screen.findByRole("dialog", { name: "Use desktop fonts?" });
    expect(prompt).toHaveAttribute("aria-modal", "false");
    expect(keepWorking.closest('[aria-hidden="true"], [inert]')).toBeNull();
    expect(document.activeElement).toBe(keepWorking);

    fireEvent.click(screen.getByRole("button", { name: "Use desktop fonts" }));
    expect(fontMocks.listFonts).toHaveBeenCalledOnce();
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "Use desktop fonts?" })).toBeNull();
    });
    expect(usePanelStore.getState().settingsSection).toBe("terminal");
    expect(usePanelStore.getState().settingsAnchor).toBe("terminal.terminalFontFamily");
  });

  it.each(["granted", "denied"] as const)("does not ask when permission is %s", async (state) => {
    fontMocks.queryPermission.mockResolvedValue(state);

    render(<DesktopFontAccessPrompt />);

    await waitFor(() => expect(fontMocks.queryPermission).toHaveBeenCalled());
    expect(screen.queryByRole("dialog", { name: "Use desktop fonts?" })).toBeNull();
  });

  it("does not ask when unsupported", () => {
    fontMocks.supported = false;

    render(<DesktopFontAccessPrompt />);

    expect(fontMocks.queryPermission).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog", { name: "Use desktop fonts?" })).toBeNull();
  });

  it("waits for shared settings hydration before deciding eligibility", async () => {
    useSharedSettings.setState({ sharedSettingsHydrated: false });
    render(<DesktopFontAccessPrompt />);

    expect(fontMocks.queryPermission).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog", { name: "Use desktop fonts?" })).toBeNull();

    act(() => useSharedSettings.setState({ sharedSettingsHydrated: true }));
    expect(await screen.findByRole("dialog", { name: "Use desktop fonts?" })).toBeInTheDocument();
  });

  it("waits while another startup permission prompt is open", async () => {
    const view = render(<DesktopFontAccessPrompt deferred />);

    expect(fontMocks.queryPermission).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog", { name: "Use desktop fonts?" })).toBeNull();

    view.rerender(<DesktopFontAccessPrompt deferred={false} />);
    expect(await screen.findByRole("dialog", { name: "Use desktop fonts?" })).toBeInTheDocument();
  });

  it("does not ask when a terminal font is already chosen", () => {
    useSharedSettings.setState({ terminalFontFamily: "Menlo" });

    render(<DesktopFontAccessPrompt />);

    expect(fontMocks.queryPermission).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog", { name: "Use desktop fonts?" })).toBeNull();
  });

  it("postpones the ask when closed instead of recording a refusal", async () => {
    const first = render(<DesktopFontAccessPrompt />);
    fireEvent.click(await screen.findByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog", { name: "Use desktop fonts?" })).toBeNull();
    expect(fontMocks.listFonts).not.toHaveBeenCalled();
    expect(localStorage.getItem("poracode.desktop-font-access-prompt.v1")).toBeNull();

    first.unmount();
    render(<DesktopFontAccessPrompt />);
    expect(await screen.findByRole("dialog", { name: "Use desktop fonts?" })).toBeInTheDocument();
  });

  it("does not ask again after the user declines", async () => {
    const first = render(<DesktopFontAccessPrompt />);
    fireEvent.click(await screen.findByRole("button", { name: "No thanks" }));
    expect(screen.queryByRole("dialog", { name: "Use desktop fonts?" })).toBeNull();
    expect(fontMocks.listFonts).not.toHaveBeenCalled();
    expect(localStorage.getItem("poracode.desktop-font-access-prompt.v1")).toBe("dismissed");

    first.unmount();
    fontMocks.queryPermission.mockClear();
    render(<DesktopFontAccessPrompt />);
    expect(fontMocks.queryPermission).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog", { name: "Use desktop fonts?" })).toBeNull();
  });

  it("does not query or ask on compact mobile layouts", () => {
    layout.compact = true;

    render(<DesktopFontAccessPrompt />);

    expect(fontMocks.queryPermission).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog", { name: "Use desktop fonts?" })).toBeNull();
  });

  it("closes after the browser refuses access", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    fontMocks.listFonts.mockRejectedValue(new Error("denied"));
    render(<DesktopFontAccessPrompt />);

    fireEvent.click(await screen.findByRole("button", { name: "Use desktop fonts" }));

    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "Use desktop fonts?" })).toBeNull();
    });
    expect(warn).toHaveBeenCalled();
    expect(usePanelStore.getState().settingsSection).toBeNull();
    warn.mockRestore();
  });

  it("anchors at bottom-1rem on draft views and lifts to bottom-10rem on thread and experiment views", async () => {
    useAppStore.setState({ view: { kind: "draft", projectId: "p-1" } });
    const draftView = render(<DesktopFontAccessPrompt />);
    const draftDialog = await screen.findByRole("dialog", { name: "Use desktop fonts?" });
    expect(draftDialog.className).toContain("bottom-[calc(1rem+env(safe-area-inset-bottom))]");
    draftView.unmount();

    useAppStore.setState({ view: { kind: "thread", panes: ["t-1"] } });
    const threadView = render(<DesktopFontAccessPrompt />);
    const threadDialog = await screen.findByRole("dialog", { name: "Use desktop fonts?" });
    expect(threadDialog.className).toContain("bottom-[calc(10rem+env(safe-area-inset-bottom))]");
    threadView.unmount();

    useAppStore.setState({
      view: { kind: "experiment", experimentId: "e-1", projectId: "p-1" },
    });
    render(<DesktopFontAccessPrompt />);
    const experimentDialog = await screen.findByRole("dialog", { name: "Use desktop fonts?" });
    expect(experimentDialog.className).toContain(
      "bottom-[calc(10rem+env(safe-area-inset-bottom))]",
    );
  });
});
