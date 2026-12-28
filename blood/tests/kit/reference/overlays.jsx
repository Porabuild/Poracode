// Real renderer controls for the overlay kit: modal, confirmation, menu and hover card.
import { useState } from "react";
import { Sparkles } from "lucide-react";
import { Label, ListBox } from "@heroui/react";
import { Modal } from "../../../../src/renderer/components/common/Modal";
import { ConfirmDialog } from "../../../../src/renderer/components/common/ConfirmDialog";
import { ResponsiveMenuSurface } from "../../../../src/renderer/components/common/ResponsiveMenuSurface";
import { PopoverSurface } from "../../../../src/renderer/components/common/PopoverSurface";
import { Button } from "../../../../src/renderer/components/common/Button";

const MENU_OPTIONS = [
  { id: "alpha", label: "Alpha" },
  { id: "beta", label: "Beta" },
  { id: "gamma", label: "Gamma" },
];

function MainOverlay({ disabled, close }) {
  return (
    <Modal
      isOpen
      onClose={close}
      isDismissLocked={disabled}
      size="md"
      title="Create project"
      description="Pick a folder and name."
      icon={<Sparkles className="size-5" />}
      footer={
        <>
          <Modal.CancelButton isDisabled={disabled} />
          <Modal.ActionButton isDisabled={disabled} onPress={close}>
            Create
          </Modal.ActionButton>
        </>
      }
    >
      <p>New projects start with an empty thread.</p>
    </Modal>
  );
}

function ConfirmOverlay({ disabled, close }) {
  return (
    <ConfirmDialog
      isOpen
      title="Remove project?"
      isPending={disabled}
      body="This deletes local threads."
      confirmLabel="Remove"
      onConfirm={close}
      onClose={close}
    />
  );
}

function MenuOverlay({ compact, disabled, close }) {
  return (
    <div style={{ position: "fixed", left: 300, top: 240 }}>
      <ResponsiveMenuSurface
        isOpen
        onOpenChange={(open) => {
          if (!open) close();
        }}
        label="Options"
        placement="top start"
        trigger={
          <Button size="sm" variant="secondary" className="invisible w-32">
            Options
          </Button>
        }
        contentClassName="w-56 p-0"
        dialogClassName="overflow-hidden"
      >
        {compact ? (
          <div className="m-sheet-list">
            {MENU_OPTIONS.map((option) => (
              <button
                type="button"
                className="m-sheet-action"
                key={option.id}
                disabled={disabled}
                onClick={close}
              >
                <span className="min-w-0 flex-1 truncate">{option.label}</span>
              </button>
            ))}
          </div>
        ) : (
          <ListBox
            aria-label="Options"
            className="poracode-menu max-h-60 overflow-y-auto"
            selectedKeys={new Set()}
            selectionMode="single"
            disallowEmptySelection
            onSelectionChange={(keys) => {
              if (keys === "all") return;
              const selected = [...keys][0];
              if (selected !== undefined) close();
            }}
          >
            {MENU_OPTIONS.map((option) => (
              <ListBox.Item
                key={option.id}
                id={option.id}
                isDisabled={disabled}
                textValue={option.label}
                className="focus-visible:outline-none"
              >
                <ListBox.ItemIndicator className="pointer-events-none" />
                <Label className="min-w-0 flex-1 truncate">{option.label}</Label>
              </ListBox.Item>
            ))}
          </ListBox>
        )}
      </ResponsiveMenuSurface>
    </div>
  );
}

function HoverOverlay() {
  return (
    <PopoverSurface className="w-64 p-3 text-xs">
      <p className="font-medium text-foreground">Thread info</p>
      <p className="mt-1 text-muted">Workspace is ready.</p>
    </PopoverSurface>
  );
}

export function Overlays({ variant, compact, disabled }) {
  const [open, setOpen] = useState(true);
  if (!open) return <Button onPress={() => setOpen(true)}>Reopen</Button>;
  const close = () => setOpen(false);
  switch (variant) {
    case "confirm":
      return <ConfirmOverlay disabled={disabled} close={close} />;
    case "menu":
      return <MenuOverlay compact={compact} disabled={disabled} close={close} />;
    case "hover":
      return <HoverOverlay />;
    default:
      return <MainOverlay disabled={disabled} close={close} />;
  }
}
