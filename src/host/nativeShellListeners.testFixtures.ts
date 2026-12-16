import { afterAll } from "vitest";
import { NativeShellListeners } from "./nativeShellListeners";

export function useNativeShellListeners() {
  const owner = new NativeShellListeners();
  afterAll(() => owner.close());
  return owner;
}
