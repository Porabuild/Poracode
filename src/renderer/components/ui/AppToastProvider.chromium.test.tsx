import { toast } from "@heroui/react";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import "@/renderer/tailwind.css";
import { applyAppTheme } from "@/renderer/theme/applyAppTheme";
import { contrastRatio, toHex } from "@/renderer/theme/colorMath";
import { APP_THEME_PRESETS } from "@/renderer/theme/themePresets";
import { readCompositedCssRgba, readCssRgba } from "@/renderer/testUtils/cssColor";
import { setViewport } from "@/renderer/testUtils/inlineLayout";
import { AppToastProvider } from "./AppToastProvider";
import { withCopyToastAction, withToastBodyPress } from "./toastContent";

// The app-wide typecheck stubs the browser provider to avoid matcher conflicts.
async function clickInBrowser(element: Element) {
  const { page } = (await import("vitest/browser")) as unknown as {
    page: { elementLocator: (el: Element) => { click: () => Promise<void> } };
  };
  await page.elementLocator(element).click();
}

function hexOf(css: string) {
  const [red, green, blue, alpha] = readCssRgba(css);
  expect(alpha).toBe(255);
  return toHex([red, green, blue]);
}

function compositedHex(fgCss: string, bgCss: string) {
  const [red, green, blue, alpha] = readCompositedCssRgba(fgCss, bgCss);
  expect(alpha).toBe(255);
  return toHex([red, green, blue]);
}

async function expectSettledInViewport(toastEl: Element) {
  await waitFor(
    () => {
      expect(toastEl.getAttribute("data-entering")).not.toBe("true");
      const rect = toastEl.getBoundingClientRect();
      expect(rect.top).toBeGreaterThanOrEqual(0);
      expect(Math.round(rect.bottom)).toBeLessThanOrEqual(window.innerHeight - 12);
    },
    { timeout: 2500 },
  );
}

afterEach(() => {
  toast.clear();
  cleanup();
  document.documentElement.removeAttribute("data-compact-layout");
});

it("renders single-line, thread-notification, and error-copy toasts with compact geometry", async () => {
  await setViewport(1280, 800);
  render(<AppToastProvider />);

  act(() => {
    toast.success("Chat starred", { timeout: 0 });
  });

  const singleTitle = await screen.findByText("Chat starred");
  const singleToast = singleTitle.closest('[data-slot="toast"]');
  expect(singleToast).not.toBeNull();
  await expectSettledInViewport(singleToast!);
  await waitFor(() => {
    const rect = singleToast!.getBoundingClientRect();
    expect(rect.width).toBeGreaterThan(100);
    expect(rect.width).toBeLessThanOrEqual(360);
    expect(rect.height).toBeLessThanOrEqual(44);
  });

  act(() => {
    toast.clear();
  });
  await waitFor(() => {
    expect(screen.queryByText("Chat starred")).not.toBeInTheDocument();
  });

  let openCalls = 0;
  const onOpen = () => {
    openCalls += 1;
  };
  act(() => {
    toast.success("Redesign in-app notifications", {
      description: "Finished · poracode",
      actionProps: withToastBodyPress(
        { children: "Open", onPress: onOpen, variant: "secondary" },
        onOpen,
      ),
      timeout: 0,
    });
  });

  const threadTitle = await screen.findByText("Redesign in-app notifications");
  const threadToast = threadTitle.closest('[data-slot="toast"]');
  expect(threadToast).not.toBeNull();
  const hitButton = threadToast!.querySelector<HTMLButtonElement>(".lc-toast__hit");
  expect(hitButton).not.toBeNull();
  expect(threadToast!.querySelector(".lc-toast__main--interactive")).not.toBeNull();
  expect(threadToast!.querySelector("button button")).toBeNull();

  await expectSettledInViewport(threadToast!);
  await waitFor(() => {
    const rect = threadToast!.getBoundingClientRect();
    const contentRect = threadToast!
      .querySelector('[data-slot="toast-content"]')!
      .getBoundingClientRect();
    const openRect = screen.getByRole("button", { name: "Open" }).getBoundingClientRect();
    expect(rect.width).toBeLessThanOrEqual(360);
    expect(rect.height).toBeLessThanOrEqual(64);
    expect(openRect.top).toBeLessThan(contentRect.bottom);
    expect(openRect.bottom).toBeGreaterThan(contentRect.top);
    expect(openRect.left).toBeGreaterThanOrEqual(contentRect.right - 2);
  });

  await clickInBrowser(hitButton!);
  expect(openCalls).toBe(1);
  await waitFor(
    () => {
      expect(screen.queryByText("Redesign in-app notifications")).not.toBeInTheDocument();
    },
    { timeout: 2000 },
  );

  let copyCalls = 0;
  act(() => {
    toast.danger("Pre-commit hook failed", {
      description:
        "husky - ~/.huskyrc is DEPRECATED\nTypeError: ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING",
      actionProps: withCopyToastAction({
        children: "Copy details",
        onPress: () => {
          copyCalls += 1;
        },
      }),
      timeout: 0,
    });
  });

  const errorTitle = await screen.findByText("Pre-commit hook failed");
  const errorToast = errorTitle.closest('[data-slot="toast"]');
  expect(errorToast).not.toBeNull();
  const copyButton = screen.getByRole("button", { name: "Copy details" });
  expect(copyButton.closest(".lc-toast__controls--overlay")).not.toBeNull();

  await expectSettledInViewport(errorToast!);
  await waitFor(() => {
    const titleRect = errorTitle.getBoundingClientRect();
    const descRect = errorToast!
      .querySelector('[data-slot="toast-description"]')!
      .getBoundingClientRect();
    expect(descRect.width).toBeGreaterThanOrEqual(titleRect.width);
  });

  await clickInBrowser(copyButton);
  expect(copyCalls).toBe(1);
  await new Promise((resolve) => setTimeout(resolve, 400));
  expect(screen.getByText("Pre-commit hook failed")).toBeInTheDocument();

  const closeButton = errorToast!.querySelector<HTMLButtonElement>('[data-slot="toast-close"]');
  expect(closeButton).not.toBeNull();
  await clickInBrowser(closeButton!);
  await waitFor(
    () => {
      expect(screen.queryByText("Pre-commit hook failed")).not.toBeInTheDocument();
    },
    { timeout: 2000 },
  );
});

it.each(["light", "dark"] as const)(
  "maintains readable contrast on frosted toast glass across all 13 themes in %s mode",
  async (mode) => {
    await setViewport(1280, 800);
    const html = document.documentElement;
    const previousTheme = html.getAttribute("data-theme");
    const hadLight = html.classList.contains("light");
    const hadDark = html.classList.contains("dark");
    html.setAttribute("data-theme", mode);
    html.classList.toggle("light", mode === "light");
    html.classList.toggle("dark", mode === "dark");

    try {
      const view = render(
        <>
          <style>{`*, *::before, *::after { transition-duration: 0s !important; }`}</style>
          <div
            data-testid="plain-canvas"
            style={{ backgroundColor: "var(--content-background)" }}
          />
          <AppToastProvider />
        </>,
      );

      act(() => {
        toast.success("Contrast heading", {
          description: "Finished · poracode",
          actionProps: withToastBodyPress(
            { children: "Open", onPress: () => undefined, variant: "secondary" },
            () => undefined,
          ),
          timeout: 0,
        });
      });

      const titleEl = await screen.findByText("Contrast heading");
      const toastEl = titleEl.closest('[data-slot="toast"]')!;
      const descEl = toastEl.querySelector('[data-slot="toast-description"]')!;
      const closeBtnEl = toastEl.querySelector('[data-slot="toast-close"]')!;
      const canvas = view.getByTestId("plain-canvas");

      for (const { id } of APP_THEME_PRESETS) {
        applyAppTheme(html, mode, id);
        const canvasBgCss = getComputedStyle(canvas).backgroundColor;
        const toastStyle = getComputedStyle(toastEl);
        const toastBgCss = toastStyle.backgroundColor;
        const [, , , toastAlpha] = readCssRgba(toastBgCss);
        expect(toastAlpha, `${id}/${mode} toast alpha`).toBeGreaterThanOrEqual(
          mode === "dark" ? 235 : 240,
        );
        expect(toastAlpha, `${id}/${mode} toast alpha`).toBeLessThan(255);
        expect(toastStyle.backdropFilter, `${id}/${mode} toast blur`).toContain("blur(24px)");
        const paintedToastBg = compositedHex(toastBgCss, canvasBgCss);

        expect(
          contrastRatio(hexOf(getComputedStyle(titleEl).color), paintedToastBg),
          `${id}/${mode} title contrast`,
        ).toBeGreaterThanOrEqual(4.5);
        expect(
          contrastRatio(hexOf(getComputedStyle(descEl).color), paintedToastBg),
          `${id}/${mode} description contrast`,
        ).toBeGreaterThanOrEqual(4.5);
        expect(
          contrastRatio(hexOf(getComputedStyle(closeBtnEl).color), paintedToastBg),
          `${id}/${mode} close button contrast`,
        ).toBeGreaterThanOrEqual(3.0);
      }
    } finally {
      applyAppTheme(html, mode, "default");
      html.classList.toggle("light", hadLight);
      html.classList.toggle("dark", hadDark);
      if (previousTheme === null) html.removeAttribute("data-theme");
      else html.setAttribute("data-theme", previousTheme);
    }
  },
);

it("keeps toasts bounded and touch-friendly inside a compact 375px viewport", async () => {
  await setViewport(375, 812);
  document.documentElement.setAttribute("data-compact-layout", "");
  document.documentElement.setAttribute("data-coarse-input", "");
  try {
    render(<AppToastProvider />);

    act(() => {
      toast.success("A long mobile notification title that truncates cleanly", {
        description: "Finished · poracode-mobile-workspace",
        actionProps: withToastBodyPress(
          { children: "Open", onPress: () => undefined, variant: "secondary" },
          () => undefined,
        ),
        timeout: 0,
      });
    });

    const titleEl = await screen.findByText(
      "A long mobile notification title that truncates cleanly",
    );
    const toastEl = titleEl.closest('[data-slot="toast"]')!;
    const regionEl = toastEl.closest('[data-slot="toast-region"]')!;
    expect(toastEl.querySelector(".lc-toast__hit")).not.toBeNull();
    expect(titleEl).toHaveClass("lc-toast__title--single");

    await waitFor(() => {
      const rect = toastEl.getBoundingClientRect();
      const openRect = screen.getByRole("button", { name: "Open" }).getBoundingClientRect();
      expect(rect.left).toBeGreaterThanOrEqual(8);
      expect(rect.right).toBeLessThanOrEqual(375);
      expect(rect.width).toBeLessThanOrEqual(355);
      expect(openRect.height).toBeGreaterThanOrEqual(36);
      expect(getComputedStyle(regionEl).insetInlineEnd).toBe("12px");
    });

    act(() => {
      toast.clear();
    });
    await waitFor(() => {
      expect(
        screen.queryByText("A long mobile notification title that truncates cleanly"),
      ).not.toBeInTheDocument();
    });

    act(() => {
      toast.danger("Coarse error", {
        description:
          "remote: permission denied while pushing refs/heads/poracode-very-long-branch-name\nline 2",
        actionProps: withCopyToastAction({ children: "Copy details", onPress: () => undefined }),
        timeout: 0,
      });
    });

    const copyBtn = await screen.findByRole("button", { name: "Copy details" });
    const coarseToast = copyBtn.closest('[data-slot="toast"]')!;
    const closeBtn = coarseToast.querySelector<HTMLButtonElement>('[data-slot="toast-close"]')!;
    const coarseDesc = coarseToast.querySelector('[data-slot="toast-description"]')!;
    await waitFor(() => {
      const copyRect = copyBtn.getBoundingClientRect();
      const closeRect = closeBtn.getBoundingClientRect();
      const descRect = coarseDesc.getBoundingClientRect();
      expect(copyRect.height).toBeGreaterThanOrEqual(36);
      expect(closeRect.height).toBeGreaterThanOrEqual(36);
      expect(copyRect.right).toBeLessThanOrEqual(closeRect.left);
      expect(descRect.top).toBeGreaterThanOrEqual(copyRect.bottom);
      expect(descRect.top).toBeGreaterThanOrEqual(closeRect.bottom);
    });
  } finally {
    document.documentElement.removeAttribute("data-coarse-input");
  }
});
