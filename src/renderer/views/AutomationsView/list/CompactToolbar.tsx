import { useState } from "react";
import { Trans, useLingui } from "@lingui/react/macro";
import { Bot, CalendarClock, Plus } from "lucide-react";
import { BottomSheet } from "@/renderer/components/common/BottomSheet";
import { MobileMachineToolbar } from "@/renderer/components/common/MobileMachineToolbar";
import { MobileCircleButton } from "@/renderer/components/mobileComposer/MobileCircleButton";
import { useLongPress } from "@/renderer/hooks/useLongPress";

/** Phone layout's bottom row: machine picker and create, with more options on long press. */
export function CompactToolbar(props: {
  desktopId: string;
  onDesktopChange: (desktopId: string | null) => void;
  canCreate: boolean;
  hasAgent: boolean;
  onCreate: () => void;
  onCreateWithAgent: () => void;
}) {
  const { t } = useLingui();
  const [sheetOpen, setSheetOpen] = useState(false);
  const longPress = useLongPress(() => setSheetOpen(true));
  return (
    <>
      <MobileMachineToolbar
        desktopId={props.desktopId}
        onDesktopChange={props.onDesktopChange}
        trailing={
          <div {...longPress}>
            <MobileCircleButton
              aria-label={t`New automation`}
              onPress={props.hasAgent ? props.onCreateWithAgent : props.onCreate}
            >
              <Plus className="size-5" />
            </MobileCircleButton>
          </div>
        }
      />
      {sheetOpen ? (
        <BottomSheet label={t`Create automation`} onClose={() => setSheetOpen(false)}>
          <div className="m-sheet-list">
            <button
              type="button"
              className="m-sheet-action"
              disabled={!props.canCreate}
              onClick={() => {
                setSheetOpen(false);
                props.onCreate();
              }}
            >
              <CalendarClock className="size-4 text-muted" />
              <Trans>Create automation</Trans>
            </button>
            <button
              type="button"
              className="m-sheet-action"
              onClick={() => {
                setSheetOpen(false);
                props.onCreateWithAgent();
              }}
            >
              <Bot className="size-4 text-muted" />
              <Trans>Create with Agent</Trans>
            </button>
          </div>
        </BottomSheet>
      ) : null}
    </>
  );
}
