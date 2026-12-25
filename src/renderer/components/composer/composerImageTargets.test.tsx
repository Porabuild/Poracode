import { renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useAppStore } from "@/renderer/state/appStore";
import {
  useComposerImageTarget,
  useCurrentComposerImageTarget,
  useReturningComposerImageTarget,
  type ComposerImage,
} from "./composerImageTargets";

const images = [
  { file: new File([new Uint8Array([1])], "edited.png", { type: "image/png" }), prompt: "Fix" },
];
const initialView = useAppStore.getState().view;

function mountComposer(id: string, enabled = true) {
  const onAttach = vi.fn<(images: readonly ComposerImage[]) => void>();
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
    currentTarget("a")?.(images);
    expect(opener.onAttach).toHaveBeenCalledWith(images);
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
    currentTarget()?.(images);
    expect(draft.onAttach).toHaveBeenCalledOnce();
  });

  it("never picks another composer while the focused one is busy", () => {
    useAppStore.setState({ view: { kind: "draft", projectId: "project-1" } as never });
    const focused = mountComposer("draft:project-1", false);
    mountComposer("b");
    expect(currentTarget()).toBeUndefined();
    focused.rerender({ enabled: true });
    expect(currentTarget()).toBeDefined();
  });

  it("keeps a remounted composer when the old one unmounts later", () => {
    const old = mountComposer("a");
    const replacement = mountComposer("a");
    old.unmount();
    currentTarget("a")?.(images);
    expect(replacement.onAttach).toHaveBeenCalledOnce();
  });

  it("holds images for a composer that is off screen until it is back and free", () => {
    const returning = () => renderHook(() => useReturningComposerImageTarget()).result.current;
    expect(returning()).toBeUndefined();
    useAppStore.setState({ view: { kind: "draft", projectId: "project-1" } as never });
    returning()?.(images);
    returning()?.(images);
    const busy = mountComposer("draft:project-1", false);
    const other = mountComposer("b");
    expect(busy.onAttach).not.toHaveBeenCalled();
    busy.rerender({ enabled: true });
    expect(busy.onAttach).toHaveBeenCalledExactlyOnceWith([...images, ...images]);
    expect(other.onAttach).not.toHaveBeenCalled();
    busy.unmount();
    expect(mountComposer("draft:project-1").onAttach).not.toHaveBeenCalled();
  });
});
