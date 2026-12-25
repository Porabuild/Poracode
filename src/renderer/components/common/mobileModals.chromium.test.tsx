import { AlertDialog, Modal } from "@heroui/react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, expect, it } from "vitest";
import { I18nTestWrapper } from "@/renderer/testUtils/i18n";
import { BottomSheet } from "./BottomSheet";
import "@/renderer/tailwind.css";

afterEach(() => {
  cleanup();
  document.documentElement.removeAttribute("data-compact-layout");
});

async function useViewport(width: number, height: number) {
  const { page } = (await import("vitest/browser")) as unknown as {
    page: { viewport: (width: number, height: number) => Promise<void> };
  };
  await page.viewport(width, height);
}

function bounds(element: Element) {
  const { top, left, width, height } = element.getBoundingClientRect();
  return { top, left, width, height };
}

function CrewLikeModal() {
  // The shared form-dialog shape: a centered card with a per-dialog desktop width cap.
  return (
    <Modal.Backdrop isOpen>
      <Modal.Container placement="center" scroll="inside" size="md">
        <Modal.Dialog className="sm:max-w-[460px]" aria-label="Edit crew">
          <Modal.CloseTrigger />
          <Modal.Header>
            <Modal.Heading>Edit crew</Modal.Heading>
          </Modal.Header>
          <Modal.Body className="p-4">Body</Modal.Body>
          <Modal.Footer>Footer</Modal.Footer>
        </Modal.Dialog>
      </Modal.Container>
    </Modal.Backdrop>
  );
}

function CrewLikeConfirm() {
  return (
    <AlertDialog.Backdrop isOpen>
      <AlertDialog.Container>
        <AlertDialog.Dialog aria-label="Remove crew">
          <AlertDialog.Header>
            <AlertDialog.Heading>Remove crew</AlertDialog.Heading>
          </AlertDialog.Header>
          <AlertDialog.Body>Body</AlertDialog.Body>
          <AlertDialog.Footer>Footer</AlertDialog.Footer>
        </AlertDialog.Dialog>
      </AlertDialog.Container>
    </AlertDialog.Backdrop>
  );
}

it.each([390, 700])(
  "fills a %i px compact viewport with a Modal dialog that is a centered card on desktop",
  async (width) => {
    await useViewport(width, 800);
    document.documentElement.setAttribute("data-compact-layout", "");
    render(<CrewLikeModal />);
    const dialog = screen.getByRole("dialog", { name: "Edit crew" });

    await waitFor(() => expect(bounds(dialog)).toEqual({ top: 0, left: 0, width, height: 800 }));
    expect(getComputedStyle(dialog).borderRadius).toBe("0px");
    expect(getComputedStyle(dialog).maxWidth).toBe("none");
    const body = dialog.querySelector(".modal__body");
    expect(body).not.toBeNull();
    expect(getComputedStyle(body!).minHeight).toBe("0px");
    expect(getComputedStyle(body!).overflowY).toBe("auto");
  },
);

it("shows desktop dialogs with the ghost close button", async () => {
  await useViewport(1200, 800);
  render(<CrewLikeModal />);
  const close = screen
    .getByRole("dialog", { name: "Edit crew" })
    .querySelector(".modal__close-trigger")!;
  const style = getComputedStyle(close);
  expect(style.width).toBe("28px");
  expect(style.height).toBe("28px");
  await waitFor(() => expect(getComputedStyle(close).backgroundColor).toBe("rgba(0, 0, 0, 0)"));
});

function ModalWithSheetOpener() {
  const [sheetOpen, setSheetOpen] = useState(false);
  return (
    <>
      <Modal.Backdrop isOpen>
        <Modal.Container placement="center" scroll="inside" size="md">
          <Modal.Dialog className="sm:max-w-[460px]" aria-label="Edit crew">
            <Modal.CloseTrigger />
            <Modal.Header>
              <Modal.Heading>Edit crew</Modal.Heading>
            </Modal.Header>
            <Modal.Body className="p-4">
              <button type="button" onClick={() => setSheetOpen(true)}>
                Open sheet
              </button>
            </Modal.Body>
            <Modal.Footer>Footer</Modal.Footer>
          </Modal.Dialog>
        </Modal.Container>
      </Modal.Backdrop>
      {sheetOpen ? (
        <BottomSheet label="Sheet actions" onClose={() => setSheetOpen(false)}>
          <div>Sheet content</div>
        </BottomSheet>
      ) : null}
    </>
  );
}

it("fills a compact viewport with an AlertDialog that is a centered card on desktop", async () => {
  await useViewport(390, 800);
  document.documentElement.setAttribute("data-compact-layout", "");
  render(<CrewLikeConfirm />);
  const dialog = screen.getByRole("alertdialog", { name: "Remove crew" });

  await waitFor(() => expect(bounds(dialog)).toEqual({ top: 0, left: 0, width: 390, height: 800 }));
  expect(getComputedStyle(dialog).borderRadius).toBe("0px");
});

it("paints a BottomSheet opened from a Modal above the modal on a compact viewport", async () => {
  await useViewport(390, 800);
  document.documentElement.setAttribute("data-compact-layout", "");
  render(
    <I18nTestWrapper>
      <ModalWithSheetOpener />
    </I18nTestWrapper>,
  );

  fireEvent.click(screen.getByRole("button", { name: "Open sheet" }));
  await screen.findByRole("dialog", { name: "Sheet actions" });

  await waitFor(() => {
    const sheetBackdrop = document.querySelector(".m-sheet-backdrop");
    expect(sheetBackdrop).toHaveAttribute("data-entered", "true");
    const sheet = document.querySelector(".m-sheet");
    if (!sheet) throw new Error("Missing .m-sheet");
    expect(sheet.getBoundingClientRect().height).toBeGreaterThan(0);
  });

  const sheetBackdrop = document.querySelector(".m-sheet-backdrop");
  if (!sheetBackdrop) throw new Error("Missing .m-sheet-backdrop");
  const modalBackdrop = [...document.querySelectorAll(".modal__backdrop")].find(
    (element) => !element.classList.contains("m-sheet-backdrop"),
  );
  if (!modalBackdrop) throw new Error("Missing modal backdrop");

  expect(getComputedStyle(sheetBackdrop).zIndex).toBe("100000");
  expect(getComputedStyle(sheetBackdrop).zIndex).toBe(getComputedStyle(modalBackdrop).zIndex);

  await waitFor(() => {
    const sheet = document.querySelector(".m-sheet");
    if (!sheet) throw new Error("Missing .m-sheet");
    const rect = sheet.getBoundingClientRect();
    expect(rect.height).toBeGreaterThan(0);
    const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
    expect(hit).not.toBeNull();
    expect(sheet.contains(hit)).toBe(true);
  });
});

function SheetWithModalOpener() {
  const [modalOpen, setModalOpen] = useState(false);
  return (
    <>
      <BottomSheet label="Sheet actions" onClose={() => {}}>
        <button type="button" onClick={() => setModalOpen(true)}>
          Open modal
        </button>
      </BottomSheet>
      {modalOpen ? (
        <Modal.Backdrop isOpen>
          <Modal.Container placement="center" scroll="inside" size="md">
            <Modal.Dialog className="sm:max-w-[460px]" aria-label="Edit crew">
              <Modal.CloseTrigger />
              <Modal.Header>
                <Modal.Heading>Edit crew</Modal.Heading>
              </Modal.Header>
              <Modal.Body className="p-4">Body</Modal.Body>
              <Modal.Footer>Footer</Modal.Footer>
            </Modal.Dialog>
          </Modal.Container>
        </Modal.Backdrop>
      ) : null}
    </>
  );
}

it("paints a Modal opened from a BottomSheet above the sheet on a compact viewport", async () => {
  await useViewport(390, 800);
  document.documentElement.setAttribute("data-compact-layout", "");
  render(
    <I18nTestWrapper>
      <SheetWithModalOpener />
    </I18nTestWrapper>,
  );

  await screen.findByRole("dialog", { name: "Sheet actions" });
  await waitFor(() => {
    const sheetBackdrop = document.querySelector(".m-sheet-backdrop");
    expect(sheetBackdrop).toHaveAttribute("data-entered", "true");
  });

  fireEvent.click(screen.getByRole("button", { name: "Open modal" }));
  const modalDialog = await screen.findByRole("dialog", { name: "Edit crew" });

  await waitFor(() => expect(modalDialog.getBoundingClientRect().height).toBeGreaterThan(0));

  const sheetBackdrop = document.querySelector(".m-sheet-backdrop");
  if (!sheetBackdrop) throw new Error("Missing .m-sheet-backdrop");
  const modalBackdrop = [...document.querySelectorAll(".modal__backdrop")].find(
    (element) => !element.classList.contains("m-sheet-backdrop"),
  );
  if (!modalBackdrop) throw new Error("Missing modal backdrop");

  expect(getComputedStyle(modalBackdrop).zIndex).toBe(getComputedStyle(sheetBackdrop).zIndex);

  await waitFor(() => {
    const rect = modalDialog.getBoundingClientRect();
    expect(rect.height).toBeGreaterThan(0);
    const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
    expect(hit).not.toBeNull();
    expect(modalDialog.contains(hit)).toBe(true);
  });
});

it("positions compact modal container with marginTop instead of CSS transform under visualViewport top offset", async () => {
  await useViewport(390, 800);
  const root = document.documentElement;
  root.setAttribute("data-compact-layout", "");
  root.setAttribute("data-visual-keyboard-open", "");
  root.style.setProperty("--m-visual-viewport-top", "40px");

  try {
    render(
      <I18nTestWrapper>
        <CrewLikeModal />
      </I18nTestWrapper>,
    );

    const dialog = await screen.findByRole("dialog", { name: "Edit crew" });
    const container = dialog.closest<HTMLElement>(".modal__container");
    expect(container).not.toBeNull();

    await waitFor(() => {
      const style = getComputedStyle(container!);
      expect(style.marginTop).toBe("40px");
      expect(style.transform).toBe("none");
    });
  } finally {
    root.style.removeProperty("--m-visual-viewport-top");
    root.removeAttribute("data-visual-keyboard-open");
    root.removeAttribute("data-compact-layout");
  }
});
