import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { toast } from "@heroui/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ThemeMode } from "@/shared/contracts";

const settingsState: {
  themeMode: ThemeMode;
  themePreset: string;
  sidebarTranslucency: boolean;
  customThemes: import("@/shared/customThemes").CustomTheme[];
  sidebarGlassTint: { light: number | null; dark: number | null };
} = {
  themeMode: "system",
  themePreset: "default",
  sidebarTranslucency: false,
  customThemes: [],
  sidebarGlassTint: { light: null, dark: null },
};

const runtime = vi.hoisted(() => ({ browser: false, remote: false }));

vi.mock("../../state/sharedSettingsStore", () => ({
  useSharedSettings: (selector: (s: typeof settingsState) => unknown) => selector(settingsState),
}));

vi.mock("@/renderer/bridge", () => ({
  isMac: () => false,
  isRemoteSession: () => runtime.remote,
  isWindows: () => false,
  readBridge: () => ({
    setWindowChrome: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
  }),
}));

vi.mock("@/renderer/clientRuntime", () => ({
  hasElectronHostBridge: () => !runtime.browser,
  isBrowserClientRuntime: () => runtime.browser,
}));

import { TOAST_WIDTH } from "./AppToastProvider";
import { AppProvider } from "./provider";
import { withCopyToastAction, withToastBodyPress } from "./toastContent";

function stubClipboard() {
  const writeText = vi.fn<(text: string) => Promise<void>>().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  return writeText;
}

function setMatchMedia(prefersDark: boolean) {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    writable: true,
    value: (query: string) => ({
      matches: query.includes("dark") ? prefersDark : !prefersDark,
      media: query,
      onchange: null,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      addListener: () => undefined,
      removeListener: () => undefined,
      dispatchEvent: () => false,
    }),
  });
}

beforeEach(() => {
  settingsState.themeMode = "system";
  settingsState.themePreset = "default";
  settingsState.sidebarTranslucency = false;
  runtime.browser = false;
  runtime.remote = false;
  settingsState.customThemes = [];
  document.documentElement.classList.remove("light", "dark");
  delete document.documentElement.dataset.sidebarGlass;
  delete document.documentElement.dataset.nativeMaterial;
  delete document.documentElement.dataset.theme;
  delete document.documentElement.dataset.themePreset;
  setMatchMedia(true);
});

afterEach(() => {
  toast.clear();
  Reflect.deleteProperty(navigator, "clipboard");
  // Restore the testSetup default matchMedia stub so other tests behave.
  setMatchMedia(true);
});

describe("AppProvider", () => {
  it("renders children", () => {
    render(
      <AppProvider>
        <div>provider works</div>
      </AppProvider>,
    );
    expect(screen.getByText("provider works")).toBeInTheDocument();
  });

  it("respects sidebarTranslucency for faux sidebar glass in the browser", async () => {
    runtime.browser = true;
    runtime.remote = true;
    settingsState.sidebarTranslucency = true;

    const { rerender } = render(
      <AppProvider contentReady>
        <span />
      </AppProvider>,
    );

    await waitFor(() => {
      expect(document.documentElement.dataset.sidebarGlass).toBe("on");
      expect(document.documentElement.dataset.nativeMaterial).toBe("off");
    });

    settingsState.sidebarTranslucency = false;
    rerender(
      <AppProvider contentReady>
        <span />
      </AppProvider>,
    );

    await waitFor(() => {
      expect(document.documentElement.dataset.sidebarGlass).toBe("off");
      expect(document.documentElement.dataset.nativeMaterial).toBe("off");
    });
  });

  it("uses a bounded compact toast width", async () => {
    render(
      <AppProvider>
        <span />
      </AppProvider>,
    );

    act(() => {
      toast("Width test");
    });

    await waitFor(() => {
      const region = document.querySelector('[data-slot="toast-region"]');
      expect(region).toHaveClass("lc-toast-region");
      expect(region).toHaveStyle({
        "--toast-width": TOAST_WIDTH,
      });
      expect(document.querySelector('[data-slot="toast"]')).not.toHaveClass("w-full");
    });
  });

  it("renders pressable thread notifications with valid ARIA structure and clickable hit area", async () => {
    const onPress = vi.fn<() => void>();
    render(
      <AppProvider>
        <span />
      </AppProvider>,
    );

    act(() => {
      toast.success("Redesign notifications", {
        description: "Finished · poracode",
        actionProps: withToastBodyPress(
          { children: "Open", onPress, variant: "secondary" },
          onPress,
        ),
        timeout: 0,
      });
    });

    const firstToastElement = await screen
      .findByText("Redesign notifications")
      .then((el) => el.closest('[data-slot="toast"]'));
    expect(firstToastElement).not.toBeNull();
    expect(firstToastElement).not.toHaveClass("w-full");
    expect(firstToastElement!.querySelector(".lc-toast__body--inline")).not.toBeNull();
    expect(firstToastElement!.querySelector("button button")).toBeNull();
    const toastContent = firstToastElement!.querySelector('[data-slot="toast-content"]');
    expect(toastContent).not.toBeNull();
    expect(toastContent!.closest("button")).toBeNull();

    fireEvent.click(firstToastElement!.querySelector(".lc-toast__hit")!);
    expect(onPress).toHaveBeenCalledTimes(1);
    await waitFor(() => {
      expect(screen.queryByText("Redesign notifications")).not.toBeInTheDocument();
    });

    act(() => {
      toast.success("Second notification", {
        description: "Finished · poracode",
        actionProps: withToastBodyPress(
          { children: "Open", onPress, variant: "secondary" },
          onPress,
        ),
        timeout: 0,
      });
    });

    await screen.findByText("Second notification");
    fireEvent.click(screen.getByRole("button", { name: "Open" }));
    expect(onPress).toHaveBeenCalledTimes(2);
    await waitFor(() => {
      expect(screen.queryByText("Second notification")).not.toBeInTheDocument();
    });

    const bodyOnlyPress = vi.fn<() => void>();
    act(() => {
      toast.success("Body press without visible action button", {
        description: "Finished · poracode",
        actionProps: withToastBodyPress({ children: "   " }, bodyOnlyPress),
        timeout: 0,
      });
    });

    const thirdToast = await screen
      .findByText("Body press without visible action button")
      .then((el) => el.closest('[data-slot="toast"]'));
    expect(thirdToast).not.toBeNull();
    expect(thirdToast!.querySelector('[data-slot="toast-action-button"]')).toBeNull();
    const thirdHit = thirdToast!.querySelector<HTMLButtonElement>(".lc-toast__hit")!;
    expect(thirdHit).toHaveAttribute("aria-label", "Body press without visible action button");
    fireEvent.click(thirdHit);
    expect(bodyOnlyPress).toHaveBeenCalledTimes(1);
    await waitFor(() => {
      expect(
        screen.queryByText("Body press without visible action button"),
      ).not.toBeInTheDocument();
    });

    const nodeTitlePress = vi.fn<() => void>();
    act(() => {
      toast.success(<span>Custom node title</span>, {
        description: "Finished · poracode",
        actionProps: withToastBodyPress({}, nodeTitlePress),
        timeout: 0,
      });
    });

    const customNodeTitle = await screen.findByText("Custom node title");
    const customNodeToast = customNodeTitle.closest('[data-slot="toast"]')!;
    const customHit = customNodeToast.querySelector<HTMLButtonElement>(".lc-toast__hit")!;
    expect(customHit).toHaveAccessibleName("Custom node title");
    fireEvent.click(customHit);
    expect(nodeTitlePress).toHaveBeenCalledTimes(1);
    await waitFor(() => {
      expect(screen.queryByText("Custom node title")).not.toBeInTheDocument();
    });

    const blankPress = vi.fn<() => void>();
    act(() => {
      toast.success("   ", {
        description: "Finished · poracode",
        actionProps: withToastBodyPress({}, blankPress),
        timeout: 0,
      });
    });

    const fallbackHit = await waitFor(() => {
      const hit = document.querySelector<HTMLButtonElement>(".lc-toast__hit");
      expect(hit).not.toBeNull();
      return hit!;
    });
    expect(fallbackHit).toHaveAccessibleName("Open");
    fireEvent.click(fallbackHit);
    expect(blankPress).toHaveBeenCalledTimes(1);
  });

  it("dismisses a toast when its close button is clicked", async () => {
    render(
      <AppProvider>
        <span />
      </AppProvider>,
    );

    act(() => {
      toast("Close me", { timeout: 0 });
    });

    const toastElement = await screen
      .findByText("Close me")
      .then((el) => el.closest('[data-slot="toast"]'));
    expect(toastElement).not.toBeNull();
    const closeButton = toastElement!.querySelector<HTMLButtonElement>('[data-slot="toast-close"]');
    expect(closeButton).not.toBeNull();

    fireEvent.click(closeButton!);
    await waitFor(() => {
      expect(screen.queryByText("Close me")).not.toBeInTheDocument();
    });
  });

  it("renders a spinner inside the indicator when isLoading is true", async () => {
    render(
      <AppProvider>
        <span />
      </AppProvider>,
    );

    act(() => {
      toast.info("Connecting to host…", { isLoading: true, timeout: 0 });
    });

    const indicator = await screen
      .findByText("Connecting to host…")
      .then((el) =>
        el.closest('[data-slot="toast"]')?.querySelector('[data-slot="toast-indicator"]'),
      );
    expect(indicator).not.toBeNull();
    expect(indicator!.querySelector(".poracode-pixel-loader")).not.toBeNull();
  });

  it("places localized copy actions in header controls, outside toast-content, without auto-closing", async () => {
    const onCopy = vi.fn<() => void>();
    render(
      <AppProvider>
        <span />
      </AppProvider>,
    );

    act(() => {
      toast.danger("Push failed", {
        description: "remote: rejected\nerror: failed to push",
        actionProps: withCopyToastAction({ children: "Details kopieren", onPress: onCopy }),
        timeout: 0,
      });
    });

    const copyButton = await screen.findByRole("button", { name: "Details kopieren" });
    expect(copyButton.closest(".lc-toast__controls--overlay")).not.toBeNull();
    const toastElement = copyButton.closest('[data-slot="toast"]')!;
    const content = toastElement.querySelector('[data-slot="toast-content"]')!;
    expect(content).not.toBeNull();
    expect(content.querySelector('[data-slot="toast-close"]')).toBeNull();
    expect(content.querySelector('[data-slot="toast-action-button"]')).toBeNull();

    fireEvent.click(copyButton);
    expect(onCopy).toHaveBeenCalledOnce();
    expect(screen.getByText("Push failed")).toBeInTheDocument();

    act(() => {
      toast.clear();
    });
    act(() => {
      toast.danger("Push failed node copy", {
        description: "remote: rejected\nerror: failed to push",
        actionProps: withCopyToastAction({ children: <span>Copy</span>, onPress: onCopy }),
        timeout: 0,
      });
    });

    const nodeCopyButton = await screen.findByRole("button", { name: "Copy details" });
    expect(nodeCopyButton.closest(".lc-toast__controls--overlay")).not.toBeNull();
  });

  it("copies the full text of any error toast and keeps its own action available", async () => {
    const writeText = stubClipboard();
    render(
      <AppProvider>
        <span />
      </AppProvider>,
    );

    const longError = `Update error: ${"detail ".repeat(40).trim()}`;
    act(() => {
      toast.danger(longError, {
        actionProps: { children: "Retry", onPress: () => undefined },
        timeout: 0,
      });
    });

    fireEvent.click(await screen.findByRole("button", { name: "Copy details" }));
    expect(writeText).toHaveBeenCalledWith(longError);
    expect(await screen.findByRole("button", { name: "Copied" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Retry" }).closest(".lc-toast__footer")).not.toBe(
      null,
    );
  });

  it("hides the default copy button when the browser has no clipboard access", async () => {
    render(
      <AppProvider>
        <span />
      </AppProvider>,
    );
    act(() => {
      toast.danger("Unable to open file", { timeout: 0 });
    });

    await screen.findByText("Unable to open file");
    expect(screen.queryByRole("button", { name: "Copy details" })).not.toBeInTheDocument();
  });

  it("offers no copy button on non-error toasts or error notifications that open a thread", async () => {
    stubClipboard();
    render(
      <AppProvider>
        <span />
      </AppProvider>,
    );
    act(() => {
      toast.success("Saved", { timeout: 0 });
      toast.danger("Failed thread", {
        description: "Error · poracode",
        actionProps: withToastBodyPress({}, () => undefined),
        timeout: 0,
      });
    });

    await screen.findByText("Failed thread");
    expect(screen.queryByRole("button", { name: "Copy details" })).not.toBeInTheDocument();
  });

  it("renders longer detailed actions and long description-less actions in the compact footer", async () => {
    render(
      <AppProvider>
        <span />
      </AppProvider>,
    );

    act(() => {
      toast.danger("Merge blocked", {
        description: "Branch protection rules blocked this merge.",
        actionProps: { children: "Retry with admin", onPress: () => undefined },
        timeout: 0,
      });
    });

    const actionButton = await screen.findByRole("button", { name: "Retry with admin" });
    const toastElement = actionButton.closest('[data-slot="toast"]')!;
    const content = toastElement.querySelector('[data-slot="toast-content"]')!;
    expect(actionButton.closest(".lc-toast__footer")).not.toBeNull();
    expect(content.querySelector('[data-slot="toast-action-button"]')).toBeNull();
    expect(content.querySelector('[data-slot="toast-close"]')).toBeNull();
    expect(actionButton).not.toHaveClass("w-full");

    act(() => {
      toast.danger("Pull requires stash", {
        actionProps: { children: "Schowaj (stash) i pobierz (pull)", onPress: () => undefined },
        timeout: 0,
      });
    });

    const longInlineAction = await screen.findByRole("button", {
      name: "Schowaj (stash) i pobierz (pull)",
    });
    expect(longInlineAction.closest(".lc-toast__footer")).not.toBeNull();
  });

  it("marks long toast descriptions as a bounded scrolling region", async () => {
    render(
      <AppProvider>
        <span />
      </AppProvider>,
    );

    act(() => {
      toast("Bounded toast", {
        description: Array.from({ length: 100 }, (_, index) => `Description line ${index}`).join(
          "\n",
        ),
        timeout: 0,
      });
    });

    await waitFor(() => {
      expect(document.querySelector('[data-slot="toast-description"]')).toHaveClass(
        "lc-toast__description",
      );
      expect(document.querySelector('[data-slot="toast"]')).toHaveClass("lc-toast");
    });
  });

  it.each([
    ["down", { clientX: 100, clientY: 170 }],
    ["left", { clientX: 30, clientY: 100 }],
    ["right", { clientX: 170, clientY: 100 }],
  ])("dismisses a toast with a touch swipe %s", async (_direction, end) => {
    render(
      <AppProvider>
        <span />
      </AppProvider>,
    );
    act(() => {
      toast("Swipe test", { timeout: 0 });
    });

    const toastElement = await screen
      .findByText("Swipe test")
      .then((title) => title.closest('[data-slot="toast"]'));
    expect(toastElement).not.toBeNull();
    Object.defineProperty(toastElement, "setPointerCapture", {
      value: vi.fn<(pointerId: number) => void>(),
    });

    fireEvent.pointerDown(toastElement!, {
      pointerId: 1,
      pointerType: "touch",
      isPrimary: true,
      clientX: 100,
      clientY: 100,
    });
    fireEvent.pointerMove(toastElement!, { pointerId: 1, pointerType: "touch", ...end });
    fireEvent.pointerUp(toastElement!, { pointerId: 1, pointerType: "touch", ...end });

    await waitFor(() => {
      expect(screen.queryByText("Swipe test")).not.toBeInTheDocument();
    });
  });

  it("keeps a toast for upward, short, and mouse drags", async () => {
    render(
      <AppProvider>
        <span />
      </AppProvider>,
    );
    act(() => {
      toast("Keep test", { timeout: 0 });
    });

    const toastElement = await screen
      .findByText("Keep test")
      .then((title) => title.closest('[data-slot="toast"]'));
    expect(toastElement).not.toBeNull();
    Object.defineProperty(toastElement, "setPointerCapture", {
      value: vi.fn<(pointerId: number) => void>(),
    });

    fireEvent.pointerDown(toastElement!, {
      pointerId: 1,
      pointerType: "touch",
      isPrimary: true,
      clientX: 100,
      clientY: 100,
    });
    fireEvent.pointerMove(toastElement!, {
      pointerId: 1,
      pointerType: "touch",
      clientX: 100,
      clientY: 20,
    });
    fireEvent.pointerUp(toastElement!, { pointerId: 1, pointerType: "touch" });

    fireEvent.pointerDown(toastElement!, {
      pointerId: 2,
      pointerType: "touch",
      isPrimary: true,
      clientX: 100,
      clientY: 100,
    });
    fireEvent.pointerMove(toastElement!, {
      pointerId: 2,
      pointerType: "touch",
      clientX: 140,
      clientY: 140,
    });
    fireEvent.pointerUp(toastElement!, { pointerId: 2, pointerType: "touch" });

    fireEvent.pointerDown(toastElement!, {
      pointerId: 3,
      pointerType: "mouse",
      isPrimary: true,
      clientX: 100,
      clientY: 100,
    });
    fireEvent.pointerMove(toastElement!, {
      pointerId: 3,
      pointerType: "mouse",
      clientX: 200,
      clientY: 200,
    });
    fireEvent.pointerUp(toastElement!, { pointerId: 3, pointerType: "mouse" });

    expect(screen.getByText("Keep test")).toBeInTheDocument();
  });

  it("applies dark class + data-theme when themeMode is explicit 'dark'", () => {
    settingsState.themeMode = "dark";
    render(
      <AppProvider>
        <span />
      </AppProvider>,
    );
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(document.documentElement.dataset.themePreset).toBe("default");
    expect(document.documentElement.classList.contains("dark")).toBe(true);
    expect(document.documentElement.classList.contains("light")).toBe(false);
  });

  it("applies light class + data-theme when themeMode is explicit 'light'", () => {
    settingsState.themeMode = "light";
    render(
      <AppProvider>
        <span />
      </AppProvider>,
    );
    expect(document.documentElement.dataset.theme).toBe("light");
    expect(document.documentElement.classList.contains("light")).toBe(true);
    expect(document.documentElement.classList.contains("dark")).toBe(false);
  });

  it("follows the system preference when themeMode is 'system' (dark)", () => {
    settingsState.themeMode = "system";
    setMatchMedia(true);
    render(
      <AppProvider>
        <span />
      </AppProvider>,
    );
    expect(document.documentElement.dataset.theme).toBe("dark");
  });

  it("follows the system preference when themeMode is 'system' (light)", () => {
    settingsState.themeMode = "system";
    setMatchMedia(false);
    render(
      <AppProvider>
        <span />
      </AppProvider>,
    );
    expect(document.documentElement.dataset.theme).toBe("light");
  });
});
