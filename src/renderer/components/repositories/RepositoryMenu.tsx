import { useEffect, type ReactNode } from "react";
import { ChevronDown, GitBranch } from "lucide-react";
import { Button } from "@/renderer/components/common/Button";
import {
  ResponsiveMenuSurface,
  useResponsiveMenu,
} from "@/renderer/components/common/ResponsiveMenuSurface";
import { loadProjectRepositories } from "@/renderer/state/projectRepositories/projectRepositoriesStore";

/** The repository control of a composer's workspace row and its menu. */
export function RepositoryMenu(props: {
  projectId: string | undefined;
  /** Names the menu, and with `text` the button. */
  label: string;
  text: string;
  isDanger?: boolean;
  isDisabled?: boolean;
  isOpen: boolean;
  onOpenChange: (isOpen: boolean) => void;
  children: ReactNode;
}) {
  const { projectId, label, text, isOpen, onOpenChange } = props;
  const { mobile } = useResponsiveMenu();
  // A command in the app's own terminal can change them without a focus event.
  useEffect(() => {
    if (isOpen && projectId) void loadProjectRepositories(projectId);
  }, [isOpen, projectId]);
  return (
    <ResponsiveMenuSurface
      isOpen={isOpen}
      onOpenChange={onOpenChange}
      label={label}
      placement="top start"
      triggerClassName="flex min-w-0 items-center"
      contentClassName="w-[27rem] max-w-[calc(100vw-2rem)] p-0"
      dialogClassName="flex max-h-[26rem] flex-col overflow-hidden !p-0"
      trigger={
        <Button
          aria-label={`${label}: ${text}`}
          isDisabled={props.isDisabled ?? false}
          size="sm"
          variant="ghost"
          className="poracode-composer-menu poracode-composer-menu--compact max-w-full min-w-0 px-2"
          {...(mobile ? { onPress: () => onOpenChange(true) } : {})}
        >
          <GitBranch className="size-3 shrink-0 text-muted" />
          <span className={`min-w-0 truncate ${props.isDanger ? "text-danger" : ""}`}>{text}</span>
          <ChevronDown className="size-3 shrink-0 text-muted" />
        </Button>
      }
    >
      {props.children}
    </ResponsiveMenuSurface>
  );
}
