import { create } from "zustand";

const useStore = create<{ drafts: Record<string, string> }>()(() => ({ drafts: {} }));

export function resetPrTextDrafts(): void {
  useStore.setState({ drafts: {} });
}

export type PrTextDraftField = "comment" | "review" | "description" | "description-base";

/**
 * Text being typed into a review. The tabs unmount when another one is shown, so it
 * lives outside them; `undefined` means the field is not being edited.
 */
export function usePrTextDraft(
  draftKey: string,
  field: PrTextDraftField,
): [string | undefined, (value: string | undefined) => void] {
  const key = `${draftKey}:${field}`;
  const value = useStore((state) => state.drafts[key]);
  return [
    value,
    (next) =>
      useStore.setState((state) => {
        const { [key]: _previous, ...rest } = state.drafts;
        return { drafts: next === undefined ? rest : { ...rest, [key]: next } };
      }),
  ];
}
