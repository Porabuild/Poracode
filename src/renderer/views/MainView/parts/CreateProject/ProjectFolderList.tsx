import { X } from "lucide-react";
import { useLingui } from "@lingui/react/macro";
import { splitPathLeaf } from "@/shared/createProject";
import { Button } from "@/renderer/components/common/Button";
import { ContentSurface } from "@/renderer/components/common/ContentSurface";

/** The folder's own name, whatever separator its machine uses. */
export function folderName(path: string): string {
  return splitPathLeaf(path).tail.replace(/^[\\/]+|[\\/]+$/g, "") || path;
}

/** The existing folders a new project is made of. */
export function ProjectFolderList(props: {
  paths: readonly string[];
  isDisabled: boolean;
  onRemove: (path: string) => void;
}) {
  const { t } = useLingui();
  return (
    <div
      role="list"
      aria-label={t`Folders`}
      className="flex max-h-72 flex-col gap-1 overflow-y-auto"
    >
      {props.paths.map((path) => {
        const name = folderName(path);
        const { head, tail } = splitPathLeaf(path);
        return (
          <ContentSurface
            key={path}
            variant="row"
            role="listitem"
            className="flex min-w-0 shrink-0 items-center gap-3 py-1 pr-1 pl-3 text-sm"
          >
            <span className="min-w-0 truncate font-medium text-foreground">{name}</span>
            <span className="flex min-w-0 flex-1 justify-end text-xs text-muted" title={path}>
              <span className="min-w-0 truncate">{head}</span>
              <span className="max-w-full shrink-0 truncate">{tail}</span>
            </span>
            <Button
              isIconOnly
              size="sm"
              variant="ghost"
              aria-label={t`Remove ${name}`}
              isDisabled={props.isDisabled}
              onPress={() => props.onRemove(path)}
            >
              <X className="size-3.5 text-muted" />
            </Button>
          </ContentSurface>
        );
      })}
    </div>
  );
}
