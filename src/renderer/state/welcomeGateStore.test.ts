import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isWelcomeSeen, useWelcomeGateStore, WELCOME_SEEN_STORAGE_KEY } from "./welcomeGateStore";

describe("welcomeGateStore", () => {
  beforeEach(() => {
    localStorage.clear();
    useWelcomeGateStore.setState({ welcomeSeen: false, backgroundWorkReleased: false });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it("markWelcomeSeen marks welcome seen and releases background work", () => {
    expect(useWelcomeGateStore.getState().welcomeSeen).toBe(false);
    expect(useWelcomeGateStore.getState().backgroundWorkReleased).toBe(false);
    useWelcomeGateStore.getState().markWelcomeSeen();
    expect(useWelcomeGateStore.getState().welcomeSeen).toBe(true);
    expect(useWelcomeGateStore.getState().backgroundWorkReleased).toBe(true);

    const settled = useWelcomeGateStore.getState();
    useWelcomeGateStore.getState().markWelcomeSeen();
    expect(useWelcomeGateStore.getState()).toBe(settled);
  });

  it("releaseBackgroundWork flips only the background gate without marking welcome seen", () => {
    expect(useWelcomeGateStore.getState().backgroundWorkReleased).toBe(false);
    useWelcomeGateStore.getState().releaseBackgroundWork();
    expect(useWelcomeGateStore.getState().backgroundWorkReleased).toBe(true);
    expect(useWelcomeGateStore.getState().welcomeSeen).toBe(false);
  });

  it("releaseBackgroundWork is idempotent and keeps the same state reference once open", () => {
    useWelcomeGateStore.getState().releaseBackgroundWork();
    const released = useWelcomeGateStore.getState();
    useWelcomeGateStore.getState().releaseBackgroundWork();
    expect(useWelcomeGateStore.getState()).toBe(released);
  });

  it("seeds released=false on a fresh install (welcome unseen)", async () => {
    vi.resetModules();
    localStorage.clear();
    const mod = await import("./welcomeGateStore");
    expect(mod.useWelcomeGateStore.getState().backgroundWorkReleased).toBe(false);
  });

  it("seeds released=true for a returning user (welcome already seen)", async () => {
    vi.resetModules();
    localStorage.setItem(WELCOME_SEEN_STORAGE_KEY, "true");
    const mod = await import("./welcomeGateStore");
    expect(mod.useWelcomeGateStore.getState().backgroundWorkReleased).toBe(true);
  });

  it("treats a manual test launch as welcome-seen without persisting the flag", async () => {
    vi.stubEnv("VITE_PORACODE_SKIP_WELCOME", "1");
    vi.resetModules();
    localStorage.clear();

    const mod = await import("./welcomeGateStore");

    expect(mod.isWelcomeSeen()).toBe(true);
    expect(mod.useWelcomeGateStore.getState().backgroundWorkReleased).toBe(true);
    expect(localStorage.getItem(WELCOME_SEEN_STORAGE_KEY)).toBeNull();
  });

  it("does not bypass welcome during an ordinary dev launch", () => {
    expect(isWelcomeSeen()).toBe(false);
  });
});
