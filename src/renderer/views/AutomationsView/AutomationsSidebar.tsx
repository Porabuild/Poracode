import type { ReactNode } from "react";
import { useLingui } from "@lingui/react/macro";
import { ArrowLeft, CalendarClock, PanelLeft, PanelLeftClose } from "lucide-react";
import type { ScheduledTask } from "@/shared/contracts";
import { SidebarButton } from "@/renderer/components/common";
import {
  overlaySidebarColumnClass,
  overlaySidebarSurfaceClass,
  sidebarFooterNavClass,
  sidebarIconRailClass,
  sidebarIconRailFooterClass,
} from "@/renderer/components/layout/sidebarChrome";
import { AutomationIcon } from "./list/AutomationIcon";
import { useSidebar } from "@/renderer/views/MainView/parts/AppShell/AppShell";
import { SIDEBAR_MIN_WIDTH } from "@/renderer/views/MainView/parts/AppShell/parts/useResizablePanels";

/** The overlay's left column, with the standard collapse rail and footer. */
export function AutomationsSidebar(props: {
  tasks: ScheduledTask[];
  selectedId: string | null;
  onSelect: (id: string) => void;
  onClose: () => void;
  children: ReactNode;
}) {
  const { t } = useLingui();
  const { isCollapsed, collapse, expand } = useSidebar();
  return (
    <div className={`relative h-full ${overlaySidebarSurfaceClass}`}>
      {isCollapsed ? (
        <div className={sidebarIconRailClass()}>
          <div className="min-h-0 flex-1 space-y-0.5 overflow-y-auto">
            {props.tasks.length === 0 ? (
              <SidebarButton
                iconOnly
                icon={<CalendarClock className="size-4" />}
                label={t`Automations`}
                isActive
              />
            ) : (
              props.tasks.map((task) => (
                <SidebarButton
                  key={task.id}
                  iconOnly
                  icon={<AutomationIcon task={task} className="size-4" />}
                  label={task.name}
                  isActive={task.id === props.selectedId}
                  isCurrentPage={task.id === props.selectedId}
                  onPress={() => props.onSelect(task.id)}
                />
              ))
            )}
          </div>
          <div className={sidebarIconRailFooterClass}>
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
          </div>
        </div>
      ) : null}
      <div
        className={`${overlaySidebarColumnClass} transition-opacity duration-150 ${
          isCollapsed ? "invisible opacity-0" : "opacity-100 delay-100"
        }`}
        style={{ minWidth: SIDEBAR_MIN_WIDTH }}
      >
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">{props.children}</div>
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
      </div>
    </div>
  );
}
