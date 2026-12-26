import { act, cleanup, fireEvent, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";

const bridgeMock = vi.hoisted(() => ({
  isRemoteSession: vi.fn<() => boolean>(() => false),
  isMac: vi.fn<() => boolean>(() => false),
}));

vi.mock("@/renderer/bridge", () => ({
  isMac: bridgeMock.isMac,
  isWindows: () => false,
  isRemoteSession: bridgeMock.isRemoteSession,
}));

import { AppearanceSettings } from "./AppearanceSettings";

const defaultAppearanceState = {
  themeMode: "dark" as const,
  themePreset: "default",
  colorfulProjectBadges: false,
  sidebarTranslucency: true,
  sidebarGlassTint: { light: null, dark: null },
  chatWidth: "standard" as const,
  uiDensity: "comfortable" as const,
  interfaceContrast: 100,
  guiChatFontSize: 13,
  uiFontFamily: "",
  codeFontFamily: "",
  codeWordWrap: false,
};

describe("AppearanceSettings", () => {
  beforeEach(() => {
    bridgeMock.isRemoteSession.mockReturnValue(false);
    bridgeMock.isMac.mockReturnValue(false);
    useSharedSettings.setState(defaultAppearanceState);
  });

  afterEach(() => {
    cleanup();
    useSharedSettings.setState(defaultAppearanceState);
  });

  it("shows desktop sidebar glass controls and distinct accessible font pickers", () => {
    render(<AppearanceSettings />);

    expect(screen.getByText("Translucent sidebar")).toBeInTheDocument();
    expect(screen.getByText("Chat width")).toBeInTheDocument();
    expect(screen.getByText("UI density")).toBeInTheDocument();
    expect(screen.getByText("Contrast")).toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "Interface & chat font" })).toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "Code font" })).toBeInTheDocument();
    expect(screen.getByText("Word wrap")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Restore defaults" })).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Thread docks placement")).not.toBeInTheDocument();
  });

  it("displays localized System UI label instead of raw sentinel and keeps typography controls shrinkable", () => {
    useSharedSettings.setState({ uiFontFamily: "system" });
    render(<AppearanceSettings />);

    const uiFontInput = screen.getByRole("combobox", { name: "Interface & chat font" });
    expect(uiFontInput).toHaveValue("System UI");

    const controlsWrapper = uiFontInput.closest(".flex.min-w-0.max-w-full");
    expect(controlsWrapper).not.toBeNull();
  });

  it("switches color scheme via visual cards, updates interface controls, and restores defaults", () => {
    render(<AppearanceSettings />);

    act(() => {
      fireEvent.click(screen.getByRole("button", { name: "Light" }));
      fireEvent.click(screen.getByRole("radio", { name: "Wide" }));
      fireEvent.click(screen.getByRole("radio", { name: "Compact" }));
      fireEvent.click(screen.getByRole("switch", { name: "Word wrap" }));
    });

    expect(useSharedSettings.getState()).toMatchObject({
      themeMode: "light",
      chatWidth: "wide",
      uiDensity: "compact",
      codeWordWrap: true,
    });

    act(() => {
      fireEvent.click(screen.getByRole("button", { name: "Restore defaults" }));
    });

    expect(useSharedSettings.getState()).toMatchObject({
      themeMode: "dark",
      chatWidth: "standard",
      uiDensity: "comfortable",
      codeWordWrap: false,
    });
  });

  it("tracks opposite-mode frosting overrides locally and preserves desktop frosting in remote sessions", () => {
    useSharedSettings.setState({
      themeMode: "dark",
      sidebarGlassTint: { light: 80, dark: null },
    });
    const { rerender } = render(<AppearanceSettings />);
    expect(screen.getByRole("button", { name: "Restore defaults" })).toBeInTheDocument();

    bridgeMock.isRemoteSession.mockReturnValue(true);
    rerender(<AppearanceSettings />);
    expect(screen.queryByRole("button", { name: "Restore defaults" })).not.toBeInTheDocument();

    act(() => {
      fireEvent.click(screen.getByRole("switch", { name: "Word wrap" }));
    });
    act(() => {
      fireEvent.click(screen.getByRole("button", { name: "Restore defaults" }));
    });
    expect(useSharedSettings.getState().sidebarGlassTint).toEqual({ light: 80, dark: null });
    expect(useSharedSettings.getState().codeWordWrap).toBe(false);
  });

  it("toggles Colorful project badges in both local and remote sessions", () => {
    const { rerender } = render(<AppearanceSettings />);

    const toggle = screen.getByRole("switch", { name: "Colorful project badges" });
    expect(toggle).not.toBeChecked();

    act(() => {
      fireEvent.click(toggle);
    });
    expect(useSharedSettings.getState().colorfulProjectBadges).toBe(true);
    expect(toggle).toBeChecked();

    bridgeMock.isRemoteSession.mockReturnValue(true);
    rerender(<AppearanceSettings />);
    expect(screen.getByRole("switch", { name: "Colorful project badges" })).toBeChecked();
  });

  it("shows translucent sidebar with browser copy while hiding native frosting in remote sessions", () => {
    bridgeMock.isRemoteSession.mockReturnValue(true);
    bridgeMock.isMac.mockReturnValue(true);

    render(<AppearanceSettings />);

    expect(screen.getByText("Translucent sidebar")).toBeInTheDocument();
    expect(screen.getByText("Translucent tint on the sidebar.")).toBeInTheDocument();
    expect(screen.queryByText("Sidebar frosting")).not.toBeInTheDocument();
    expect(screen.getByLabelText("GUI chat font size")).toBeInTheDocument();
  });

  it("shows one row of themes by default, keeps a deep selection visible, and toggles Show more", () => {
    render(<AppearanceSettings />);

    expect(screen.getByRole("button", { name: "Poracode" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Monokai" })).not.toBeInTheDocument();

    const showMore = screen.getByRole("button", { name: /Show more/i });
    expect(showMore).toHaveAttribute("aria-expanded", "false");

    act(() => {
      fireEvent.click(showMore);
    });

    expect(screen.getByRole("button", { name: "Monokai" })).toBeInTheDocument();
    act(() => {
      fireEvent.click(screen.getByRole("button", { name: "Monokai" }));
    });
    expect(useSharedSettings.getState().themePreset).toBe("monokai");

    act(() => {
      fireEvent.click(screen.getByRole("button", { name: "Show less" }));
    });
    expect(screen.getByRole("button", { name: "Monokai" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Dracula" })).not.toBeInTheDocument();
  });
});
