import { useEffect, useId, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { NotebookPen, Plus, RefreshCw } from "lucide-react";
import { plural } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import { useNotesStore } from "@/renderer/state/notesStore";
import { TodoCheckButton } from "@/renderer/views/MainView/parts/RightPanel/parts/NotesPanel/TodoCheckButton";
import { firstNotesLine } from "./notesPreviewText";
import {
  ThreadToolPreviewAction,
  ThreadToolPreviewActions,
  ThreadToolPreviewCard,
  ThreadToolPreviewItems,
  ThreadToolPreviewNote,
  ThreadToolPreviewRows,
  type ThreadToolPreviewRow,
} from "./ThreadToolPreviewCard";

const MAX_TODO_LINES = 4;

/** One-line to-do entry, styled like the Notes panel's add row. */
function AddTodoInput(props: { projectId: string; inputRef?: RefObject<HTMLInputElement | null> }) {
  const { projectId, inputRef } = props;
  const { t } = useLingui();
  const addTodo = useNotesStore((s) => s.addTodo);
  const [draft, setDraft] = useState("");
  return (
    <div className="form-field flex items-center gap-1.5 rounded-2xl bg-transparent">
      <Plus className="size-3.5 shrink-0 text-muted/70" aria-hidden="true" />
      <input
        ref={inputRef}
        className="poracode-borderless-field m-0 h-5 min-w-0 flex-1 border-0 bg-transparent p-0 text-[11px] leading-5 text-foreground placeholder:text-field-placeholder outline-none"
        placeholder={t`Add a to-do…`}
        aria-label={t`Add to-do`}
        enterKeyHint="done"
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
        onKeyDown={(event) => {
          if (event.key !== "Enter" || event.nativeEvent.isComposing || event.keyCode === 229) {
            return;
          }
          event.preventDefault();
          const text = draft.trim();
          if (!text) return;
          addTodo(projectId, text);
          setDraft("");
        }}
      />
    </div>
  );
}

export function NotesToolPreview({ projectId }: { projectId: string }) {
  const { t } = useLingui();
  const listId = useId();
  const cardRef = useRef<HTMLDivElement>(null);
  const addInputRef = useRef<HTMLInputElement>(null);
  const pendingFocusRef = useRef<{ index: number; prevKey: string } | null>(null);
  const entry = useNotesStore((s) => s.byProject[projectId]);
  const refresh = useNotesStore((s) => s.refresh);
  const toggleTodo = useNotesStore((s) => s.toggleTodo);
  // A passive preview loads unloaded notes once, quietly; a ready or loading
  // entry (possibly a dirty draft) is never refreshed from here.
  useEffect(() => {
    const current = useNotesStore.getState().byProject[projectId];
    if (!current || current.status === "unloaded") refresh(projectId, false, { quiet: true });
  }, [projectId, refresh]);

  const openTodos = entry ? entry.todos.filter((todo) => !todo.done) : [];
  const shownOpenTodoKey = openTodos
    .slice(0, MAX_TODO_LINES)
    .map((todo) => todo.id)
    .join("|");
  const editable = entry?.status === "ready" && !entry.conflict;

  // Toggling an open to-do removes its focused button from the list; move focus
  // to the next checkbox (or the add input when none remain) instead of dropping
  // focus to document.body and breaking Escape.
  useLayoutEffect(() => {
    const pending = pendingFocusRef.current;
    if (!pending) return;
    if (!editable) {
      pendingFocusRef.current = null;
      return;
    }
    if (pending.prevKey === shownOpenTodoKey) return;
    pendingFocusRef.current = null;
    const buttons = cardRef.current?.querySelectorAll<HTMLButtonElement>(
      "button.lc-notes-todo-toggle",
    );
    if (buttons && buttons.length > 0) {
      buttons[Math.min(pending.index, buttons.length - 1)]?.focus({ preventScroll: true });
      return;
    }
    addInputRef.current?.focus({ preventScroll: true });
  }, [editable, shownOpenTodoKey]);

  const title = t`Notes`;
  const ready = entry?.status === "ready";
  const conflicted = Boolean(entry?.conflict);
  const openCount = openTodos.length;
  const doneCount = (entry?.todos.length ?? 0) - openCount;
  const noteLine = entry ? firstNotesLine(entry.doc) : undefined;
  const isEmpty = Boolean(entry && ready && !conflicted && entry.todos.length === 0 && !noteLine);
  const openLabel = t`${plural(openCount, { one: "# open", other: "# open" })}`;
  const doneLabel = t`${plural(doneCount, { one: "# done", other: "# done" })}`;
  const todoRows: ThreadToolPreviewRow[] =
    entry && entry.todos.length > 0
      ? [
          {
            key: "todos",
            label: t`To-dos`,
            value: doneCount > 0 ? `${openLabel} · ${doneLabel}` : openLabel,
          },
        ]
      : [];
  const hasBody = Boolean(isEmpty || openTodos.length > 0 || editable || noteLine || conflicted);
  if (!entry || !hasBody) {
    return <ThreadToolPreviewCard icon={NotebookPen} title={title} rows={todoRows} />;
  }
  return (
    <ThreadToolPreviewCard icon={NotebookPen} title={title} rows={todoRows}>
      <div ref={cardRef} className="space-y-1.5">
        {isEmpty ? <ThreadToolPreviewNote>{t`No notes yet`}</ThreadToolPreviewNote> : null}
        <ThreadToolPreviewItems
          items={openTodos.slice(0, MAX_TODO_LINES).map((todo, index) => {
            const labelId = `${listId}-${todo.id}`;
            return {
              key: todo.id,
              label: <span id={labelId}>{todo.text}</span>,
              ...(editable
                ? {
                    leading: (
                      <TodoCheckButton
                        done={todo.done}
                        ariaDescribedBy={labelId}
                        onToggle={() => {
                          if (cardRef.current?.contains(document.activeElement)) {
                            pendingFocusRef.current = { index, prevKey: shownOpenTodoKey };
                          }
                          toggleTodo(projectId, todo.id);
                        }}
                      />
                    ),
                  }
                : {}),
            };
          })}
        />
        {editable ? <AddTodoInput projectId={projectId} inputRef={addInputRef} /> : null}
        {noteLine ? (
          <ThreadToolPreviewRows
            rows={[{ key: "note", label: t`Note`, value: noteLine, truncateValue: true }]}
          />
        ) : null}
        {conflicted ? (
          <>
            <ThreadToolPreviewNote>
              {t`Project Notes changed elsewhere. Your draft is still here.`}
            </ThreadToolPreviewNote>
            <ThreadToolPreviewActions>
              <ThreadToolPreviewAction
                icon={RefreshCw}
                label={t`Load saved notes`}
                onPress={() => refresh(projectId, true)}
              />
            </ThreadToolPreviewActions>
          </>
        ) : null}
      </div>
    </ThreadToolPreviewCard>
  );
}
