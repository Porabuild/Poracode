import { useState } from "react";
import { Dropdown, Label } from "@heroui/react";
import { useLingui } from "@lingui/react/macro";
import { FilePlus, FolderPlus, Plus } from "lucide-react";
import { useCompactLayout } from "@/renderer/adaptiveLayout";
import { BottomSheet } from "@/renderer/components/common/BottomSheet";
import { MobileCircleButton } from "@/renderer/components/mobileComposer/MobileCircleButton";

export function ProjectTreeCreateMenu(props: {
  readonly compact?: boolean;
  readonly onCreate: (type: "file" | "directory") => void;
}) {
  const { t } = useLingui();
  const compact = useCompactLayout() || Boolean(props.compact);
  const [sheetOpen, setSheetOpen] = useState(false);

  if (compact) {
    return (
      <>
        <MobileCircleButton
          aria-label={t`Add`}
          className="text-muted"
          onPress={() => setSheetOpen(true)}
        >
          <Plus className="size-4" />
        </MobileCircleButton>
        <BottomSheet isOpen={sheetOpen} label={t`Add`} onClose={() => setSheetOpen(false)}>
          <div className="m-sheet-head">
            <span>{t`Add`}</span>
          </div>
          <div className="m-sheet-list" role="menu" aria-label={t`Add`}>
            <button
              type="button"
              role="menuitem"
              className="m-sheet-action"
              onClick={() => {
                setSheetOpen(false);
                props.onCreate("file");
              }}
            >
              <FilePlus className="size-4 shrink-0 text-muted" />
              <span>{t`New File`}</span>
            </button>
            <button
              type="button"
              role="menuitem"
              className="m-sheet-action"
              onClick={() => {
                setSheetOpen(false);
                props.onCreate("directory");
              }}
            >
              <FolderPlus className="size-4 shrink-0 text-muted" />
              <span>{t`New Folder`}</span>
            </button>
          </div>
        </BottomSheet>
      </>
    );
  }

  return (
    <Dropdown>
      <MobileCircleButton aria-label={t`Add`} className="text-muted">
        <Plus className="size-4" />
      </MobileCircleButton>
      <Dropdown.Popover placement="top end">
        <Dropdown.Menu
          aria-label={t`Add`}
          selectionMode="none"
          className="poracode-menu min-w-44"
          onAction={(key) => {
            if (key === "new-file") props.onCreate("file");
            if (key === "new-folder") props.onCreate("directory");
          }}
        >
          <Dropdown.Item id="new-file" textValue={t`New File`}>
            <FilePlus className="size-4 shrink-0 text-muted" />
            <Label>{t`New File`}</Label>
          </Dropdown.Item>
          <Dropdown.Item id="new-folder" textValue={t`New Folder`}>
            <FolderPlus className="size-4 shrink-0 text-muted" />
            <Label>{t`New Folder`}</Label>
          </Dropdown.Item>
        </Dropdown.Menu>
      </Dropdown.Popover>
    </Dropdown>
  );
}
