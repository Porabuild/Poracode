import { createContext, useContext } from "react";

/**
 * True inside the composer toolbar's hidden layout probes. Controls that own
 * live state or an imperative handle (such as the voice button) render a
 * same-size placeholder there, so only the visible instance records or answers
 * a shared ref.
 */
export const ComposerProbeContext = createContext(false);

export function useIsComposerProbe(): boolean {
  return useContext(ComposerProbeContext);
}
