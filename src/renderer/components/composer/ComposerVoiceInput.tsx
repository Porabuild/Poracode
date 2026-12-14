import { Suspense, type RefObject } from "react";
import { useIsComposerProbe } from "./composerProbe";
import { LazyVoiceInputButton } from "./LazyVoiceInputButton";
import type { MentionInputHandle } from "./MentionInput";
import type { VoiceInputHandle } from "./VoiceInputButton";

interface ComposerVoiceInputProps {
  /** Whether the voice button should render at all (settings + session gate). */
  show: boolean;
  isDisabled: boolean;
  /**
   * Surface a reason instead of hiding: the button renders disabled with
   * this as its tooltip.
   */
  unavailableHint?: string | undefined;
  mentionRef: RefObject<MentionInputHandle | null>;
  /**
   * Forwarded to the underlying button so keyboard callers (the dictation
   * shortcut) can toggle recording via {@link VoiceInputHandle.toggle}.
   */
  voiceInputRef?: RefObject<VoiceInputHandle | null>;
  /** Reports whether dictation is recording or transcribing. */
  onDictatingChange?: (dictating: boolean) => void;
}

/**
 * Shared wiring for the composer's voice-input button: gates on {@link show},
 * lazy-loads the button behind Suspense, and routes its
 * transcript callbacks into the mention input. Both the draft and thread
 * composers render this rather than repeating the plumbing.
 */
export function ComposerVoiceInput({
  show,
  isDisabled,
  unavailableHint,
  mentionRef,
  voiceInputRef,
  onDictatingChange,
}: ComposerVoiceInputProps) {
  const probe = useIsComposerProbe();
  if (!show) return null;
  // Layout probes only measure width; a real button there would also claim
  // the shared voice ref, so sends and shortcuts would reach a hidden copy.
  if (probe) {
    return (
      <span
        aria-hidden="true"
        className="poracode-composer-voice-probe inline-block h-8 w-9 shrink-0"
      />
    );
  }
  return (
    <Suspense fallback={null}>
      <LazyVoiceInputButton
        ref={voiceInputRef}
        isDisabled={isDisabled}
        {...(unavailableHint !== undefined ? { unavailableHint } : {})}
        {...(onDictatingChange ? { onDictatingChange } : {})}
        onTranscript={(text) => mentionRef.current?.commitVoiceTranscript(text)}
        onTranscriptPreview={(text) => mentionRef.current?.previewVoiceTranscript(text)}
        onTranscriptCancel={() => mentionRef.current?.clearVoiceTranscriptPreview()}
      />
    </Suspense>
  );
}
