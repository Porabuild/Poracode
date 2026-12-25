import { Code, Eye, Maximize2, Save, X } from "lucide-react";
import { Tooltip } from "@heroui/react";
import { PixelLoader } from "@/renderer/components/common/PixelLoader";
import { useFileEditorStore } from "@/renderer/state/fileEditorStore";
import { Trans, useLingui } from "@lingui/react/macro";
import { readBridge } from "@/renderer/bridge";
import { panelHeaderIconButtonClass } from "@/renderer/components/layout/sidebarChrome";
import { useKeybindingStore } from "@/renderer/commands/keybindingStore";
import { formatCommandShortcut } from "@/renderer/commands/keybindingMatcher";
import { EDITOR_TOGGLE_MARKDOWN_PREVIEW_COMMAND_ID } from "@/shared/keybindings";

export function EditorToolbar(props: {
  /** The file has a rendered view (markdown, SVG) the user can toggle to. */
  hasRenderedView: boolean;
  showPreview: boolean;
  onTogglePreview: () => void;
  isDirty: boolean;
  activePath: string | null;
  onSave: () => void;
  onOpenFullscreen?: () => void;
  onClose?: () => void;
}) {
  const { t } = useLingui();
  const saving = useFileEditorStore(
    (state) => !!(props.activePath && state.buffers[props.activePath]?.saveId),
  );
  const {
    hasRenderedView,
    showPreview,
    onTogglePreview,
    isDirty,
    activePath,
    onSave,
    onOpenFullscreen,
    onClose,
  } = props;
  const keybindings = useKeybindingStore((state) => state.keybindings);
  const previewShortcut = formatCommandShortcut(
    EDITOR_TOGGLE_MARKDOWN_PREVIEW_COMMAND_ID,
    keybindings,
    readBridge().platform,
  );

  return (
    <>
      {hasRenderedView ? (
        <Tooltip delay={300}>
          <Tooltip.Trigger>
            <button
              type="button"
              className={panelHeaderIconButtonClass}
              aria-label={showPreview ? t`Show source` : t`Show preview`}
              onClick={onTogglePreview}
            >
              {showPreview ? <Code className="size-3.5" /> : <Eye className="size-3.5" />}
            </button>
          </Tooltip.Trigger>
          <Tooltip.Content placement="bottom">
            <span className="flex items-center gap-2">
              {showPreview ? <Trans>Show source</Trans> : <Trans>Show preview</Trans>}
              {previewShortcut ? (
                <span className="rounded border border-[color:var(--border)] px-1.5 py-0.5 text-[11px] text-muted">
                  {previewShortcut}
                </span>
              ) : null}
            </span>
          </Tooltip.Content>
        </Tooltip>
      ) : null}
      {activePath ? (
        <Tooltip delay={300}>
          <Tooltip.Trigger>
            <button
              type="button"
              className={`${panelHeaderIconButtonClass} ${
                isDirty && !saving ? "text-foreground" : "pointer-events-none opacity-40"
              }`}
              aria-label={t`Save`}
              disabled={!isDirty || saving}
              aria-busy={saving}
              onClick={onSave}
            >
              {saving ? <PixelLoader size="xs" aria-hidden /> : <Save className="size-3.5" />}
            </button>
          </Tooltip.Trigger>
          <Tooltip.Content placement="bottom">
            <Trans>Save</Trans>
          </Tooltip.Content>
        </Tooltip>
      ) : null}
      {onOpenFullscreen ? (
        <button
          type="button"
          className={panelHeaderIconButtonClass}
          title={t`Open fullscreen`}
          aria-label={t`Open fullscreen`}
          onClick={onOpenFullscreen}
        >
          <Maximize2 className="size-3.5" />
        </button>
      ) : null}
      {onClose ? (
        <button
          type="button"
          className={panelHeaderIconButtonClass}
          title={t`Close editor`}
          aria-label={t`Close editor`}
          onClick={onClose}
        >
          <X className="size-3.5" />
        </button>
      ) : null}
    </>
  );
}
