import { ArrowLeft, FileDiff, PanelLeft, PanelLeftClose } from "lucide-react";
import { useLingui } from "@lingui/react/macro";
import { SidebarButton } from "@/renderer/components/common";
import {
  sidebarFooterNavClass,
  sidebarIconRailFooterClass,
} from "@/renderer/components/layout/sidebarChrome";
import { useSidebar } from "@/renderer/views/MainView/parts/AppShell/AppShell";

/** What remains of the Git review sidebar while it is collapsed. */
export function GitReviewIconRail(props: { showNav: boolean; onClose: () => void }) {
  const { t } = useLingui();
  const { expand } = useSidebar();
  return (
    <div className="absolute inset-0 z-10 flex h-full min-h-0 flex-col items-start gap-3 pl-2 pb-1 pt-0">
      <div className="min-h-0 flex-1 space-y-0.5 overflow-y-auto">
        <SidebarButton
          iconOnly
          icon={<FileDiff className="size-4" />}
          label={t`Changes`}
          isActive
        />
      </div>
      <div className={sidebarIconRailFooterClass}>
        {props.showNav && (
          <>
            <SidebarButton
              iconOnly
              icon={<ArrowLeft className="size-4" />}
              label={t`Return to app`}
              onPress={props.onClose}
            />
            <SidebarButton
              iconOnly
              icon={<PanelLeft className="size-4" />}
              label={t`Show sidebar`}
              onPress={expand}
            />
          </>
        )}
      </div>
    </div>
  );
}

/** Bottom navigation of the full-page Git review sidebar. */
export function GitReviewFooterNav(props: { onClose: () => void }) {
  const { t } = useLingui();
  const { collapse } = useSidebar();
  return (
    <div className={sidebarFooterNavClass}>
      <SidebarButton
        icon={<ArrowLeft className="size-4" />}
        label={t`Return to app`}
        onPress={props.onClose}
      />
      <SidebarButton
        icon={<PanelLeftClose className="size-4" />}
        label={t`Hide sidebar`}
        onPress={collapse}
      />
    </div>
  );
}
