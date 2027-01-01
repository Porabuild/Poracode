import { Button } from "./Button";
import { useState } from "react";
import { fireEvent, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";

vi.mock("@/renderer/adaptiveLayout", () => ({ useCompactLayout: () => false }));
vi.mock("@/renderer/bridge", () => ({ isRemoteSession: () => true }));
vi.mock("@heroui/react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@heroui/react")>()),
  useMediaQuery: () => false,
}));
import { ResponsiveMenuSurface, useResponsiveMenu } from "./ResponsiveMenuSurface";

afterEach(() => {
  vi.unstubAllEnvs();
  window.history.replaceState(null, "", "/");
});

describe("responsive remote menus", () => {
  it.each(["extension-build", "sidebar-preview"])(
    "keeps %s menus anchored despite a narrow or coarse pointer media query",
    (surface) => {
      if (surface === "extension-build") {
        vi.stubEnv("VITE_PORACODE_BUILD_TARGET", "extension");
      } else {
        window.history.replaceState(null, "", "/?surface=chat-sidebar");
      }
      expect(renderHook(() => useResponsiveMenu()).result.current).toEqual({
        mobile: false,
        stackSubmenus: true,
      });
    },
  );

  it("keeps drawers available to ordinary remote clients without desktop pointer media", () => {
    expect(renderHook(() => useResponsiveMenu()).result.current).toEqual({
      mobile: true,
      stackSubmenus: false,
    });
  });

  it("forwards fullScreen to the mobile BottomSheet and reports expanded=true to children", async () => {
    render(
      <ResponsiveMenuSurface
        isOpen
        fullScreen
        onOpenChange={() => {}}
        label="Select model"
        trigger={<button type="button">Select model</button>}
      >
        {({ expanded }) => (
          <div data-testid="surface-state">{expanded ? "expanded" : "compact"}</div>
        )}
      </ResponsiveMenuSurface>,
    );

    await screen.findByRole("dialog", { name: "Select model" });
    expect(document.querySelector(".m-sheet")).toHaveAttribute("data-full-screen", "true");
    expect(screen.getByTestId("surface-state")).toHaveTextContent("expanded");
  });
});

it.each(["native", "hero"])(
  "keeps one %s button as the trigger and Escape focus target",
  async (kind) => {
    window.history.replaceState(null, "", "/?surface=chat-sidebar");
    const notify = vi.fn<(open: boolean) => void>();
    function Picker() {
      const [open, setOpen] = useState(false);
      return (
        <ResponsiveMenuSurface
          isOpen={open}
          dismissOnEscape
          label="Options"
          trigger={
            kind === "native" ? <button type="button">Picker</button> : <Button>Picker</Button>
          }
          onOpenChange={(value) => {
            notify(value);
            setOpen(value);
          }}
        >
          <button type="button">Inside</button>
        </ResponsiveMenuSurface>
      );
    }
    render(<Picker />);
    const trigger = screen.getByRole("button", { name: "Picker" });
    expect(screen.getAllByRole("button")).toHaveLength(1);
    expect(trigger.parentElement?.closest('[tabindex="0"]')).toBeNull();
    fireEvent.click(trigger);
    const inner = await screen.findByRole("button", { name: "Inside" });
    inner.focus();
    fireEvent.keyDown(inner, { key: "Escape" });
    await waitFor(() => expect(trigger).toHaveFocus());
    expect(notify.mock.calls).toEqual([[true], [false]]);
  },
);
