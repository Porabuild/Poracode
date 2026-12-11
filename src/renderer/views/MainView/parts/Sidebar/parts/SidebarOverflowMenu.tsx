import { Dropdown, Label } from "@heroui/react";
import { Ellipsis } from "lucide-react";
import type { ReactNode } from "react";
import { useLingui } from "@lingui/react/macro";
import { sidebarIconButtonClass } from "@/renderer/components/common/SidebarButton";

export interface SidebarOverflowActionItem {
  key: string;
  icon: ReactNode;
  label: string;
  isActive: boolean;
  onPress: () => void;
  onPreload?: () => void;
  tooltip?: ReactNode;
  hasBadge?: boolean;
}

/**
 * Shared kebab overflow menu for sidebar navigation bars: `SidebarFooterNav`
 * (when horizontal width overflows) and `CollapsedSidebarRail` (when vertical
 * height overflows). Carries active highlight when the current destination is
 * inside the menu, and preloads lazy targets on open.
 */
export function SidebarOverflowMenu(props: {
  items: readonly SidebarOverflowActionItem[];
  placement: "top end" | "right bottom";
}) {
  const { items, placement } = props;
  const { t } = useLingui();
  if (items.length === 0) return null;

  const hasActive = items.some((item) => item.isActive);
  const hasBadge = items.some((item) => item.hasBadge);

  return (
    <Dropdown
      onOpenChange={(open) => {
        if (open) {
          for (const item of items) item.onPreload?.();
        }
      }}
    >
      <Dropdown.Trigger
        aria-label={t`More`}
        className={`${sidebarIconButtonClass({ isActive: hasActive })} relative`}
      >
        <Ellipsis className="size-4" />
        {hasBadge ? (
          <span
            aria-hidden="true"
            className="absolute right-1.5 top-1.5 size-1.5 rounded-full bg-accent"
          />
        ) : null}
      </Dropdown.Trigger>
      <Dropdown.Popover placement={placement}>
        <Dropdown.Menu
          aria-label={t`More`}
          className="poracode-menu min-w-48"
          selectionMode="single"
          selectedKeys={items.filter((item) => item.isActive).map((item) => item.key)}
          onAction={(key) => {
            items.find((item) => item.key === String(key))?.onPress();
          }}
        >
          {items.map((item) => (
            <Dropdown.Item key={item.key} id={item.key} textValue={item.label}>
              <span className="relative flex size-4 shrink-0 items-center justify-center text-muted">
                {item.icon}
                {item.hasBadge ? (
                  <span
                    aria-hidden="true"
                    className="absolute -right-1 -top-1 size-1.5 rounded-full bg-accent"
                  />
                ) : null}
              </span>
              <Label>{item.label}</Label>
              <Dropdown.ItemIndicator />
            </Dropdown.Item>
          ))}
        </Dropdown.Menu>
      </Dropdown.Popover>
    </Dropdown>
  );
}
