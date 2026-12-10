import type { ThreadComposerControlRequest } from "@/renderer/state/threadComposerControlStore";
import type { ComposerControl } from "../ThreadComposer";

export function withComposerControlOpenSignal(
  controls: readonly ComposerControl[],
  controlOpenRequest: ThreadComposerControlRequest | null,
): ComposerControl[] {
  return controls.map((control): ComposerControl => {
    if (controlOpenRequest?.target === "model" && control.kind === "provider-model") {
      return { ...control, openSignal: controlOpenRequest.nonce };
    }
    if (controlOpenRequest?.target === "effort" && control.kind === "effort-context") {
      return { ...control, openSignal: controlOpenRequest.nonce };
    }
    if (controlOpenRequest?.target === "crew" && control.kind === "crew") {
      return { ...control, openSignal: controlOpenRequest.nonce };
    }
    return control;
  });
}
