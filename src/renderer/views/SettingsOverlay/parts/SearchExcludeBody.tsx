import { ContentSurface } from "@/renderer/components/common/ContentSurface";
import { type ReactNode, startTransition, useState } from "react";
import { Trans, useLingui } from "@lingui/react/macro";
import { Lock, Trash2 } from "lucide-react";
import { Button, Input, ToggleSwitch } from "@/renderer/components/common";
import { iconButtonClass } from "@/renderer/components/common/IconButton";
import { LOCKED_SEARCH_EXCLUDE } from "@/shared/searchExclude";
import { SettingRow, SettingsGroup, SettingsSection } from "./SettingsForm";

interface SearchExcludeBodyProps {
  /** Effective `useIgnoreFiles` value for this scope. */
  useIgnoreFiles: boolean;
  /** Description shown under the "Use ignore files" label. */
  useIgnoreFilesNote: ReactNode;
  /** Setter for `useIgnoreFiles` in this scope. */
  onUseIgnoreFilesChange: (value: boolean) => void;
  /** Optional reset action (project-only override). */
  useIgnoreFilesResetAction?: ReactNode;

  /**
   * The current scope's exclude map. For the global view this is the user's
   * `searchExclude`; for the project view it's the project override map.
   */
  value: Record<string, boolean>;
  /**
   * Inherited exclude map from lower layers (defaults for global view;
   * defaults + global for project view). Patterns enabled here that the
   * scope hasn't overridden are shown as inherited rows.
   */
  baseline: Record<string, boolean>;
  /** Replace the scope's exclude map. */
  onValueChange: (next: Record<string, boolean>) => void;
  /** Search anchors — set only by the global Settings view (see ./settingsSearchIndex). */
  useIgnoreFilesAnchorId?: string;
  excludePatternsAnchorId?: string;
}

interface Row {
  pattern: string;
  inherited: boolean;
  locked?: boolean;
}

export function SearchExcludeBody(props: SearchExcludeBodyProps) {
  const { t } = useLingui();
  const {
    useIgnoreFiles,
    useIgnoreFilesNote,
    onUseIgnoreFilesChange,
    useIgnoreFilesResetAction,
    value,
    baseline,
    onValueChange,
    useIgnoreFilesAnchorId,
    excludePatternsAnchorId,
  } = props;

  const rows = buildRows(baseline, value);

  function remove(pattern: string) {
    const baselineEnabled = baseline[pattern] === true;
    const ownEntry = value[pattern];
    if (baselineEnabled && ownEntry === undefined) {
      onValueChange({ ...value, [pattern]: false });
    } else {
      const { [pattern]: _, ...rest } = value;
      onValueChange(rest);
    }
  }

  function add(pattern: string) {
    if (value[pattern] === true) return;
    onValueChange({ ...value, [pattern]: true });
  }

  return (
    <div className="space-y-5">
      <SettingsGroup>
        <SettingRow
          {...(useIgnoreFilesAnchorId ? { anchorId: useIgnoreFilesAnchorId } : {})}
          title={t`Use ignore files`}
          description={useIgnoreFilesNote}
        >
          <div className="flex shrink-0 items-center gap-2">
            <ToggleSwitch
              aria-label={t`Use ignore files`}
              isSelected={useIgnoreFiles}
              onChange={(selected) => {
                startTransition(() => onUseIgnoreFilesChange(selected));
              }}
            />
            {useIgnoreFilesResetAction}
          </div>
        </SettingRow>
      </SettingsGroup>

      <SettingsSection
        {...(excludePatternsAnchorId ? { anchorId: excludePatternsAnchorId } : {})}
        title={t`Exclude patterns`}
        description={<Trans>Globs hidden from @file search.</Trans>}
      >
        <div className="space-y-2.5">
          <ExcludeList rows={rows} onRemove={remove} />
          <AddPatternInput onAdd={add} />
        </div>
      </SettingsSection>
    </div>
  );
}

function ExcludeList(props: { rows: Row[]; onRemove: (pattern: string) => void }) {
  const { t } = useLingui();
  if (props.rows.length === 0) {
    return (
      <ContentSurface className="px-2.5 py-1 text-xs text-muted">
        <Trans>No patterns.</Trans>
      </ContentSurface>
    );
  }
  return (
    <ContentSurface variant="group" className="max-h-[280px] overflow-y-auto">
      {props.rows.map((row) => {
        const pattern = row.pattern;
        return (
          <div key={pattern} className="flex h-8 items-center gap-2 px-2.5">
            <code className="flex-1 truncate font-mono text-xs text-foreground">{pattern}</code>
            {row.inherited && !row.locked && (
              <span className="text-[10px] uppercase tracking-wide text-muted">
                <Trans comment="Badge on an exclude pattern inherited from a lower scope">
                  inherited
                </Trans>
              </span>
            )}
            {row.locked ? (
              <span
                className="flex size-6 items-center justify-center text-muted"
                title={t`Always excluded`}
              >
                <Lock className="size-3" />
              </span>
            ) : (
              <button
                type="button"
                aria-label={t`Remove ${pattern}`}
                onClick={() => props.onRemove(pattern)}
                className={iconButtonClass()}
              >
                <Trash2 className="size-3" />
              </button>
            )}
          </div>
        );
      })}
    </ContentSurface>
  );
}

function AddPatternInput(props: { onAdd: (pattern: string) => void }) {
  const { t } = useLingui();
  const [draft, setDraft] = useState("");

  function commit() {
    const trimmed = draft.trim();
    if (!trimmed) return;
    props.onAdd(trimmed);
    setDraft("");
  }

  return (
    <div className="flex gap-2">
      <Input
        aria-label={t`Add pattern`}
        className="flex-1"
        placeholder="**/your-glob"
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            commit();
          }
        }}
      />
      <Button variant="secondary" onPress={commit}>
        <Trans>Add</Trans>
      </Button>
    </div>
  );
}

function buildRows(baseline: Record<string, boolean>, value: Record<string, boolean>): Row[] {
  const rows: Row[] = [];
  const seen = new Set<string>();

  for (const pattern of LOCKED_SEARCH_EXCLUDE) {
    seen.add(pattern);
    rows.push({ pattern, inherited: true, locked: true });
  }

  for (const pattern of Object.keys(baseline)) {
    if (seen.has(pattern)) continue;
    if (baseline[pattern] !== true) continue;
    seen.add(pattern);
    const own = value[pattern];
    if (own === false) continue; // explicitly overridden off in this scope
    rows.push({ pattern, inherited: own === undefined });
  }
  for (const [pattern, enabled] of Object.entries(value)) {
    if (seen.has(pattern)) continue;
    if (!enabled) continue;
    rows.push({ pattern, inherited: false });
  }

  return rows;
}
