import { useLingui } from "@lingui/react/macro";
import { localizeHostMessage } from "@/shared/messages";
import { SHARED_MESSAGE_DESCRIPTORS } from "./sharedMessages";

/** Translates stored host text, and follows the active locale. */
export function useHostMessage(): (raw: string) => string {
  const { t } = useLingui();
  return (raw) =>
    localizeHostMessage(raw, (key, params) => {
      const descriptor = { ...SHARED_MESSAGE_DESCRIPTORS[key], ...(params && { values: params }) };
      return t(descriptor);
    });
}
