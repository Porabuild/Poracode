// @vitest-environment jsdom

import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { DictationFinishOutcome, VoiceInputHandle } from "./VoiceInputButton";
import { useDictationSubmit } from "./useDictationSubmit";

function voiceHandle(dictating: boolean, finish: Promise<DictationFinishOutcome>) {
  return {
    current: {
      toggle: () => true,
      isDictating: () => dictating,
      finishDictation: vi.fn<() => Promise<DictationFinishOutcome>>(() => finish),
    } satisfies VoiceInputHandle,
  };
}

describe("useDictationSubmit", () => {
  it("submits immediately when no dictation is running", () => {
    const ref = voiceHandle(false, Promise.resolve("empty"));
    const { result } = renderHook(() => useDictationSubmit(ref));
    const submit = vi.fn<(afterDictation: boolean) => void>();
    act(() => result.current.submitAfterDictation(submit));
    expect(submit).toHaveBeenCalledExactlyOnceWith(false);
    expect(ref.current.finishDictation).not.toHaveBeenCalled();
  });

  it("waits for the transcript, ignores repeat presses, then submits once", async () => {
    let finish!: (outcome: DictationFinishOutcome) => void;
    const ref = voiceHandle(
      true,
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const { result } = renderHook(() => useDictationSubmit(ref));
    const submit = vi.fn<() => void>();
    act(() => result.current.submitAfterDictation(submit));
    act(() => result.current.submitAfterDictation(submit));
    expect(result.current.pending).toBe(true);
    expect(submit).not.toHaveBeenCalled();

    await act(async () => finish("committed"));
    expect(submit).toHaveBeenCalledExactlyOnceWith(true);
    expect(ref.current.finishDictation).toHaveBeenCalledOnce();
    expect(result.current.pending).toBe(false);
  });

  it("drops the send when transcription fails", async () => {
    const ref = voiceHandle(true, Promise.resolve("failed"));
    const { result } = renderHook(() => useDictationSubmit(ref));
    const submit = vi.fn<() => void>();
    await act(async () => result.current.submitAfterDictation(submit));
    expect(submit).not.toHaveBeenCalled();
    expect(result.current.pending).toBe(false);
  });

  it("keeps recording when the composer cannot send yet", () => {
    const ref = voiceHandle(true, Promise.resolve("committed"));
    const { result } = renderHook(() => useDictationSubmit(ref));
    const submit = vi.fn<() => void>();
    act(() => result.current.submitAfterDictation(submit, false));
    expect(ref.current.finishDictation).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
    expect(result.current.pending).toBe(false);
  });
});
