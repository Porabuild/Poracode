import { fireEvent, screen, within } from "@testing-library/react";
import { Sparkles } from "lucide-react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderWithI18n } from "@/renderer/testUtils/i18n";
import {
  consumeTopMobileBackHandler,
  resetMobileBackHandlersForTest,
  useMobileBackHandler,
} from "./mobileSheetStack";
import { dynamicActivate } from "@/renderer/i18n/i18n";
import { Modal } from "./Modal";
import { AlertModal, ConfirmDialog } from "./ConfirmDialog";

afterEach(() => {
  resetMobileBackHandlersForTest();
});

describe("Modal base component", () => {
  it("allows a compound close control to take its name from another element", () => {
    renderWithI18n(
      <Modal isOpen aria-label="Test" showCloseButton={false}>
        <span id="dismiss-name">Dismiss example</span>
        <Modal.CloseTrigger aria-labelledby="dismiss-name" />
      </Modal>,
    );
    expect(screen.getByRole("button", { name: "Dismiss example" })).toHaveAttribute(
      "aria-labelledby",
      "dismiss-name",
    );
  });
  it("translates the default close button and preserves an explicit accessible name", async () => {
    await dynamicActivate("de");
    try {
      const view = renderWithI18n(<Modal isOpen title="Dialog" onClose={() => {}} />);
      expect(screen.getByRole("button", { name: "Schließen" })).toBeInTheDocument();
      const labels: Record<string, string | undefined> = { "aria-label": undefined };
      view.rerender(
        <Modal isOpen title="Dialog" showCloseButton={false}>
          <Modal.CloseTrigger {...labels} />
        </Modal>,
      );
      expect(screen.getByRole("button", { name: "Schließen" })).toBeInTheDocument();
      view.rerender(<Modal isOpen title="Dialog" closeButtonLabel="Custom" onClose={() => {}} />);
      expect(screen.getByRole("button", { name: "Custom" })).toBeInTheDocument();
      view.unmount();
    } finally {
      await dynamicActivate("en");
    }
  });
  it("renders declarative title, description, body, close trigger, and canonical footer buttons", () => {
    const onClose = vi.fn<() => void>();
    const onConfirm = vi.fn<() => void>();
    renderWithI18n(
      <Modal
        isOpen
        onClose={onClose}
        size="md"
        title="Create project"
        description="Pick a folder and name."
        footer={
          <>
            <Modal.CancelButton />
            <Modal.ActionButton onPress={onConfirm}>Create</Modal.ActionButton>
          </>
        }
      >
        <p>Form fields</p>
      </Modal>,
    );

    const dialog = screen.getByRole("dialog", { name: "Create project" });
    expect(dialog).toHaveClass("max-w-[560px]");
    expect(dialog.querySelector(".modal__close-trigger")).not.toBeNull();
    expect(within(dialog).getByText("Pick a folder and name.")).toBeInTheDocument();
    expect(within(dialog).getByText("Form fields")).toBeInTheDocument();

    const cancel = within(dialog).getByRole("button", { name: "Cancel" });
    expect(cancel).toHaveClass("button--ghost", "text-muted");
    const action = within(dialog).getByRole("button", { name: "Create" });
    expect(action).toHaveClass("button--tertiary");

    fireEvent.click(action);
    expect(onConfirm).toHaveBeenCalledOnce();

    fireEvent.click(cancel);
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("applies the direct modal icon marker only when an icon is present", () => {
    const view = renderWithI18n(
      <Modal isOpen title="What's New" icon={<Sparkles />} description="Updated">
        <p>Notes</p>
      </Modal>,
    );

    const header = screen.getByRole("dialog").querySelector<HTMLElement>(".modal__header")!;
    expect(header).toHaveAttribute("data-direct-modal-icon", "");
    expect(header.querySelector(":scope > .modal__icon")).not.toBeNull();

    view.rerender(
      <Modal isOpen title="What's New" description="Updated">
        <p>Notes</p>
      </Modal>,
    );
    const updatedHeader = screen.getByRole("dialog").querySelector<HTMLElement>(".modal__header")!;
    expect(updatedHeader).not.toHaveAttribute("data-direct-modal-icon");
    expect(updatedHeader.querySelector(":scope > .modal__icon")).toBeNull();
  });

  it("supports composed mode with Modal.Header, Modal.Body, and Modal.Footer", () => {
    renderWithI18n(
      <Modal isOpen size="lg" showCloseButton={false}>
        <Modal.Header title="Composed modal" />
        <Modal.Body flush>
          <div>Edge-to-edge body</div>
        </Modal.Body>
        <Modal.Footer>
          <Modal.CancelButton>Close</Modal.CancelButton>
        </Modal.Footer>
      </Modal>,
    );

    const dialog = screen.getByRole("dialog", { name: "Composed modal" });
    expect(dialog).toHaveClass("max-w-[680px]");
    expect(dialog.querySelector(".modal__close-trigger")).toBeNull();
    expect(dialog.querySelector(".modal__body")).toHaveClass("p-0");
    expect(within(dialog).getByRole("button", { name: "Close" })).toBeInTheDocument();
  });

  it("registers and consumes the compact mobile back handler when dismissable", () => {
    const onClose = vi.fn<() => void>();
    renderWithI18n(
      <Modal isOpen onClose={onClose} title="Mobile modal">
        <p>Body</p>
      </Modal>,
    );

    expect(consumeTopMobileBackHandler()).toBe(true);
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("respects custom bodyClassName gap utilities without emitting conflicting gap-3", () => {
    renderWithI18n(
      <Modal isOpen title="Folder picker" bodyClassName="gap-2">
        <div>Row</div>
      </Modal>,
    );

    const body = screen.getByRole("dialog").querySelector<HTMLElement>(".modal__body")!;
    expect(body).toHaveClass("flex", "flex-col", "gap-2");
    expect(body).not.toHaveClass("gap-3");
  });

  it("swallows compact mobile back without popping underlying handlers while dismiss-locked", () => {
    const parentBack = vi.fn<() => void>();
    const onClose = vi.fn<() => void>();

    function StackHarness({ open, locked }: { open: boolean; locked: boolean }) {
      useMobileBackHandler(true, parentBack);
      return (
        <Modal isOpen={open} onClose={onClose} isDismissLocked={locked} title="Saving modal">
          <p>Body</p>
        </Modal>
      );
    }

    // Mount the underlying view first (real navigation order), then open the modal on top.
    const view = renderWithI18n(<StackHarness open={false} locked />);
    view.rerender(<StackHarness open locked />);

    expect(consumeTopMobileBackHandler()).toBe(true);
    expect(onClose).not.toHaveBeenCalled();
    expect(parentBack).not.toHaveBeenCalled();

    view.rerender(<StackHarness open locked={false} />);
    expect(consumeTopMobileBackHandler()).toBe(true);
    expect(onClose).toHaveBeenCalledOnce();
    expect(parentBack).not.toHaveBeenCalled();
  });
});

describe("ConfirmDialog and AlertModal base components", () => {
  it("renders ConfirmDialog with canonical footer buttons and swallows mobile back while pending", () => {
    const parentBack = vi.fn<() => void>();
    const onClose = vi.fn<() => void>();
    const onConfirm = vi.fn<() => void>();

    function ConfirmStack({ open, pending }: { open: boolean; pending: boolean }) {
      useMobileBackHandler(true, parentBack);
      return (
        <ConfirmDialog
          isOpen={open}
          title="Delete item?"
          body="This cannot be undone."
          confirmLabel="Delete"
          onConfirm={onConfirm}
          onClose={onClose}
          isPending={pending}
        />
      );
    }

    const view = renderWithI18n(<ConfirmStack open={false} pending />);
    view.rerender(<ConfirmStack open pending />);

    const dialog = screen.getByRole("alertdialog", { name: "Delete item?" });
    expect(dialog).toHaveClass("max-w-[440px]");
    expect(within(dialog).getByRole("button", { name: "Cancel" })).toBeDisabled();
    expect(consumeTopMobileBackHandler()).toBe(true);
    expect(onClose).not.toHaveBeenCalled();
    expect(parentBack).not.toHaveBeenCalled();

    view.rerender(<ConfirmStack open pending={false} />);
    expect(consumeTopMobileBackHandler()).toBe(true);
    expect(onClose).toHaveBeenCalledOnce();
    expect(parentBack).not.toHaveBeenCalled();
  });

  it("renders AlertModal with optional status icon marker and AlertModal.CancelButton", () => {
    const onClose = vi.fn<() => void>();
    renderWithI18n(
      <AlertModal isOpen onClose={onClose}>
        <AlertModal.Header status="warning" title="Heads up" description="Short explanation." />
        <AlertModal.Body>Details</AlertModal.Body>
        <AlertModal.Footer>
          <AlertModal.CancelButton />
        </AlertModal.Footer>
      </AlertModal>,
    );

    const dialog = screen.getByRole("alertdialog", { name: "Heads up" });
    const header = dialog.querySelector<HTMLElement>(".alert-dialog__header")!;
    expect(header).toHaveAttribute("data-direct-alert-icon", "");
    expect(header.querySelector(":scope > .alert-dialog__icon")).not.toBeNull();
    expect(within(dialog).getByText("Short explanation.")).toBeInTheDocument();
  });
});
