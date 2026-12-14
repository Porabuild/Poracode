import { useRef, useState, type RefObject } from "react";
import type { VoiceInputHandle } from "./VoiceInputButton";

/**
 * Lets a composer send while dictation is still recording or transcribing:
 * the send waits for the transcript to land in the editor, then runs. Pass
 * {@link onDictatingChange} to the voice button so the composer can keep its
 * send button enabled while the editor is still empty.
 */
export function useDictationSubmit(voiceInputRef: RefObject<VoiceInputHandle | null>) {
  const [dictating, setDictating] = useState(false);
  const [pending, setPending] = useState(false);
  const pendingRef = useRef(false);

  /**
   * Runs {@link submit} now, or after dictation finishes. `submit` should read
   * the editor and the composer's latest state when it runs, since the
   * transcript arrives in between; `afterDictation` tells it the editor was
   * just filled by voice. A failed or cancelled transcription drops the send
   * so a partial message never goes out. While {@link canSend} is false the
   * recording is left running instead of being stopped for a send that would
   * not happen.
   */
  function submitAfterDictation(submit: (afterDictation: boolean) => void, canSend = true) {
    const voice = voiceInputRef.current;
    if (!voice?.isDictating?.() || !voice.finishDictation) {
      submit(false);
      return;
    }
    if (pendingRef.current || !canSend) return;
    pendingRef.current = true;
    setPending(true);
    void voice.finishDictation().then((outcome) => {
      pendingRef.current = false;
      setPending(false);
      if (outcome !== "failed") submit(true);
    });
  }

  return { dictating, pending, onDictatingChange: setDictating, submitAfterDictation };
}
