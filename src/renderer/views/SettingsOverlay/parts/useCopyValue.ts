import { toast } from "@heroui/react";
import { useLingui } from "@lingui/react/macro";

/** Clipboard copy with a localized success toast; `failureMessage` on failure. */
export function useCopyValue() {
  const { t } = useLingui();
  return async (value: string, label: string, failureMessage: string) => {
    try {
      await navigator.clipboard.writeText(value);
      toast.success(t`${label} copied.`);
    } catch {
      toast.danger(failureMessage);
    }
  };
}
