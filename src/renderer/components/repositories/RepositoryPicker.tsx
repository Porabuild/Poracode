import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { Checkbox } from "@heroui/react";
import { ChevronRight, Folder, GitBranch } from "lucide-react";
import { Trans, useLingui } from "@lingui/react/macro";
import { Button } from "@/renderer/components/common/Button";
import { useResponsiveMenu } from "@/renderer/components/common/ResponsiveMenuSurface";
import { PickerSearch } from "./PickerSearch";
import { RepositoryBranchList } from "./RepositoryBranchList";
import { handleRowKeys } from "./rowKeys";
import { SharedBranchList } from "./SharedBranchList";
import { isUsable, type RepositoryChoice } from "./useRepositoryChoices";

export interface RepositoryPickerActions {
  readonly onToggle: (repositoryId: string, isSelected: boolean) => void;
  /** Chooses the base branch in each of these repositories. Absent where it cannot be chosen. */
  readonly onChooseBase?: (repositoryIds: readonly string[], branch: string) => void;
}

type View = { kind: "list" } | { kind: "shared" } | { kind: "repository"; id: string };

/**
 * The menu of the repository control. Without `actions` it only shows which
 * branch each repository is on.
 */
export function RepositoryPicker(props: {
  choices: readonly RepositoryChoice[];
  actions?: RepositoryPickerActions;
  /** Replaces the phone's Done button, for a menu that ends with an action. */
  footer?: ReactNode;
  onClose: () => void;
}) {
  const { choices, actions, footer } = props;
  const onChooseBase = actions?.onChooseBase;
  const { t } = useLingui();
  const { mobile } = useResponsiveMenu();
  const [search, setSearch] = useState("");
  const [view, setView] = useState<View>({ kind: "list" });
  const rootRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  /** Where focus returns after a branch list. */
  const returnTo = useRef<string | null>(null);
  // Chosen repositories lead the list, but rows must not move under the pointer.
  const [order] = useState(() => {
    const rank = (choice: RepositoryChoice) =>
      choice.isRequired ? 0 : choice.lockedBranch !== undefined ? 1 : choice.isSelected ? 2 : 3;
    return new Map(
      choices
        .toSorted((a, b) => rank(a) - rank(b))
        .map((choice, index) => [choice.repository.id, index]),
    );
  });

  useEffect(() => {
    if (view.kind !== "list") return;
    const id = returnTo.current;
    returnTo.current = null;
    const opener = id
      ? rootRef.current?.querySelector<HTMLElement>(`[data-opens="${CSS.escape(id)}"]`)
      : null;
    if (opener) opener.focus();
    else if (!mobile) searchRef.current?.focus();
  }, [view.kind, mobile]);

  function open(next: Exclude<View, { kind: "list" }>) {
    returnTo.current = next.kind === "repository" ? `repo:${next.id}` : "shared";
    setView(next);
  }
  const back = () => setView({ kind: "list" });

  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key !== "Escape" || view.kind === "list") return;
    event.stopPropagation();
    event.preventDefault();
    back();
  }

  const opened =
    view.kind === "repository"
      ? choices.find((choice) => choice.repository.id === view.id)
      : undefined;
  const selected = choices.filter((choice) => choice.isSelected);
  const available = choices.filter(
    (choice) => isUsable(choice) && choice.lockedBranch === undefined,
  );
  const wanted = search.trim().toLowerCase();
  const rows = choices
    .filter(({ repository }) =>
      `${repository.name} ${repository.description ?? ""}`.toLowerCase().includes(wanted),
    )
    .toSorted((a, b) => (order.get(a.repository.id) ?? 0) - (order.get(b.repository.id) ?? 0));
  const count = choices.length;

  let body: ReactNode;
  if (opened && onChooseBase) {
    body = (
      <RepositoryBranchList
        key={opened.repository.id}
        choice={opened}
        onBack={back}
        onSelect={(branch) => {
          onChooseBase([opened.repository.id], branch);
          back();
        }}
      />
    );
  } else if (view.kind === "shared" && onChooseBase) {
    body = (
      <SharedBranchList
        choices={selected.length > 0 ? selected : available}
        onBack={back}
        onSelect={(branch, ids) => {
          onChooseBase(ids, branch);
          back();
        }}
      />
    );
  } else {
    body = (
      <>
        <PickerSearch
          ref={searchRef}
          label={count > 20 ? t`Search ${count} repos` : t`Search repos`}
          value={search}
          onValueChange={setSearch}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === "ArrowDown") {
              event.preventDefault();
              rootRef.current
                ?.querySelector<HTMLElement>("[data-picker-row] :is(input, button):not(:disabled)")
                ?.focus();
            } else if (event.key === "Enter") {
              event.preventDefault();
              const only = rows.length === 1 ? rows[0] : undefined;
              if (only && actions && canToggle(only)) {
                actions.onToggle(only.repository.id, !only.isSelected);
              }
            }
          }}
        />
        <div
          role="presentation"
          className={`flex min-h-0 flex-1 flex-col overflow-y-auto ${mobile ? "" : "max-h-80"}`}
          onKeyDown={(event) => handleRowKeys(event, searchRef.current)}
        >
          {rows.map((choice) => (
            <RepositoryRow
              key={choice.repository.id}
              choice={choice}
              actions={actions}
              onOpenBranches={() => open({ kind: "repository", id: choice.repository.id })}
            />
          ))}
          {rows.length === 0 ? (
            <p className="px-2 py-4 text-center text-sm text-muted">
              <Trans>No repositories found</Trans>
            </p>
          ) : null}
        </div>
        {onChooseBase && available.length > 1 ? (
          <button
            type="button"
            data-opens="shared"
            className={`flex shrink-0 cursor-pointer items-center gap-2 rounded-xl px-2 text-left text-sm text-foreground outline-none transition-colors hover:bg-[var(--row-hover)] focus-visible:focus-ring ${mobile ? "min-h-11" : "min-h-9"}`}
            onClick={() => open({ kind: "shared" })}
          >
            <GitBranch className="size-4 shrink-0 text-muted" aria-hidden />
            <span className="min-w-0 flex-1 truncate">
              <Trans>Use one branch</Trans>
            </span>
            <ChevronRight className="size-3.5 shrink-0 text-muted" aria-hidden />
          </button>
        ) : null}
        {footer !== undefined ? (
          footer
        ) : mobile ? (
          <Button variant="tertiary" className="w-full shrink-0" onPress={props.onClose}>
            <Trans>Done</Trans>
          </Button>
        ) : null}
      </>
    );
  }

  return (
    <div
      ref={rootRef}
      role="presentation"
      data-repository-picker=""
      className={`flex min-h-0 flex-1 flex-col gap-1.5 ${mobile ? "" : "p-2"}`}
      onKeyDown={handleKeyDown}
    >
      {body}
    </div>
  );
}

function canToggle(choice: RepositoryChoice): boolean {
  return isUsable(choice) && !choice.isRequired && choice.lockedBranch === undefined;
}

function RepositoryRow(props: {
  choice: RepositoryChoice;
  actions: RepositoryPickerActions | undefined;
  onOpenBranches: () => void;
}) {
  const { choice, actions, onOpenBranches } = props;
  const { repository, base, lockedBranch, isSelected } = choice;
  const { t } = useLingui();
  const { mobile } = useResponsiveMenu();
  const { name, description } = repository;
  const isLocked = lockedBranch !== undefined;
  /** Ticked for good. */
  const isFixed = isLocked || choice.isRequired;
  const usable = isUsable(choice);
  const problem =
    repository.state === "missing"
      ? t`Folder not found`
      : repository.state === "not_downloaded"
        ? t`Not downloaded`
        : undefined;
  const note = isLocked ? t`In use` : (problem ?? description);
  const text = (
    <span className="flex min-w-0 flex-1 items-baseline gap-2 text-sm">
      <span
        className={`max-w-full truncate font-medium ${usable ? "text-foreground" : "text-muted"}`}
      >
        {name}
      </span>
      {note ? <span className="min-w-0 flex-1 truncate text-xs text-muted">{note}</span> : null}
    </span>
  );
  const branch = isLocked ? lockedBranch : base.name;
  const isBroken =
    isSelected &&
    (base.state === "missing" || base.state === "none" || base.state === "unreadable");
  const branchName = base.name;
  const branchText = !isBroken
    ? branch
    : base.state === "missing"
      ? t`${branchName} not found`
      : base.state === "unreadable"
        ? t`Couldn't read branches`
        : t`Choose a branch`;
  const height = mobile ? "min-h-11" : "min-h-9";

  return (
    <div
      data-picker-row=""
      data-repository={repository.id}
      className={`flex shrink-0 items-center gap-1 rounded-xl px-2 ${height} ${
        canToggle(choice) && actions ? "transition-colors hover:bg-[var(--row-hover)]" : ""
      }`}
    >
      {actions ? (
        <Checkbox
          aria-label={name}
          isSelected={isSelected || isLocked}
          isDisabled={!canToggle(choice)}
          className={`min-w-0 flex-1 cursor-pointer justify-center self-stretch ${isFixed ? "opacity-100!" : ""}`}
          onChange={(next) => actions.onToggle(repository.id, next)}
          onKeyDown={(event) => {
            // React Aria keeps keys to itself; the list and the menu need the rest.
            if (event.key !== "Enter") return event.continuePropagation();
            actions.onToggle(repository.id, !isSelected);
          }}
        >
          <Checkbox.Content
            className={`flex w-full min-w-0 items-center gap-2.5 ${mobile ? "min-h-11" : "min-h-9"}`}
          >
            <Checkbox.Control
              className={`shrink-0 border border-[var(--hairline-strong)] shadow-none ${
                isFixed ? "opacity-50 grayscale" : ""
              }`}
            >
              <Checkbox.Indicator />
            </Checkbox.Control>
            {text}
          </Checkbox.Content>
        </Checkbox>
      ) : (
        <span className="flex min-w-0 flex-1 items-center gap-2.5">
          <Folder className="size-4 shrink-0 text-muted" aria-hidden />
          {text}
        </span>
      )}
      {!usable ? null : isLocked || !actions?.onChooseBase ? (
        <span
          className={`max-w-[45%] shrink-0 truncate px-1 text-xs ${
            actions && isBroken ? "text-danger" : "text-muted"
          }`}
        >
          {branch || t`detached HEAD`}
        </span>
      ) : (
        <button
          type="button"
          data-opens={`repo:${repository.id}`}
          aria-label={branch ? t`Branch of ${name}: ${branch}` : t`Choose a branch of ${name}`}
          className={`flex max-w-[45%] shrink-0 cursor-pointer items-center gap-1 self-stretch rounded-lg px-1 text-xs outline-none transition-colors hover:text-foreground focus-visible:focus-ring ${
            isBroken ? "text-danger" : "text-muted"
          }`}
          onClick={onOpenBranches}
        >
          <span className="min-w-0 truncate">{branchText}</span>
          <ChevronRight className="size-3 shrink-0" aria-hidden />
        </button>
      )}
    </div>
  );
}
