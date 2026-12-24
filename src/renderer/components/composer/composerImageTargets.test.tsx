import { renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useAppStore } from "@/renderer/state/appStore";
import { useComposerImageTarget, useCurrentComposerImageTarget } from "./composerImageTargets";

const file = new File([new Uint8Array([1])], "edited.png", { type: "image/png" });
const initialView = useAppStore.getState().view;

function mountComposer(id: string, enabled = true) {
  const onAttach = vi.fn<(file: File) => void>();
  const hook = renderHook(
    (props: { enabled: boolean }) => useComposerImageTarget(id, props.enabled, onAttach),
    { initialProps: { enabled } },
  );
  return { ...hook, onAttach };
}
const currentTarget = (opener?: string) =>
  renderHook(() => useCurrentComposerImageTarget(opener)).result.current;

beforeEach(() => useAppStore.setState({ view: initialView }));

describe("composer image targets", () => {
  it("uses the opener's composer, never another one while that is busy", () => {
    const opener = mountComposer("a");
    const other = mountComposer("b");
    currentTarget("a")?.(file);
    expect(opener.onAttach).toHaveBeenCalledWith(file);
    expect(other.onAttach).not.toHaveBeenCalled();
    opener.rerender({ enabled: false });
    expect(currentTarget("a")).toBeUndefined();
  });

  it("without an opener uses the focused composer, else the only one", () => {
    const draft = mountComposer("draft:project-1");
    expect(currentTarget()).toBeDefined();
    mountComposer("b");
    expect(currentTarget()).toBeUndefined();
    useAppStore.setState({ view: { kind: "draft", projectId: "project-1" } as never });
    currentTarget()?.(file);
    expect(draft.onAttach).toHaveBeenCalledOnce();
  });

  it("keeps a remounted composer when the old one unmounts later", () => {
    const old = mountComposer("a");
    const replacement = mountComposer("a");
    old.unmount();
    currentTarget("a")?.(file);
    expect(replacement.onAttach).toHaveBeenCalledOnce();
  });
});
