import { afterEach, describe, expect, it, vi } from "vitest";
import { PlaybackGrants, PLAYBACK_GRANT_TTL_MS } from "./playbackGrants";

afterEach(() => vi.useRealTimers());
describe("playback grants", () => {
  it("supports repeat requests until release, expiry or session revocation, with no bearer retention", () => {
    vi.useFakeTimers();
    const store = new PlaybackGrants<{ file: string }>();
    const first = store.issue({ file: "one" }, "session-one", Date.now() + 3600_000);
    const other = store.issue({ file: "two" }, "session-two", Date.now() + 3600_000);
    expect(first.ticket).toMatch(/^pc_media_[\w-]{43}$/u);
    const held = store.read(first.ticket);
    expect(store.read(first.ticket).value).toEqual({ file: "one" });
    store.release(first.ticket, "session-two");
    expect(held.signal.aborted).toBe(false);
    store.revokeSession("session-one");
    expect(held.signal.aborted).toBe(true);
    expect(() => store.read(first.ticket)).toThrow("expired");
    const secondHeld = store.read(other.ticket);
    vi.advanceTimersByTime(PLAYBACK_GRANT_TTL_MS);
    expect(secondHeld.signal.aborted).toBe(true);
    expect(() => store.read(other.ticket)).toThrow("expired");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("extends only a live owning ticket, retains the stream signal and aborts naturally at the renewed bounded expiry", () => {
    vi.useFakeTimers();
    const store = new PlaybackGrants<string>();
    const retired = vi.fn<() => void>();
    const limit = Date.now() + 200_000;
    const source = store.issue("file", "owner", limit, retired);
    const held = store.read(source.ticket);
    vi.advanceTimersByTime(90_000);
    expect(() => store.renew(source.ticket, "other", limit)).toThrow("expired");
    expect(store.renew(source.ticket, "owner", limit)).toEqual({
      ticket: source.ticket,
      expiresAt: new Date(limit).toISOString(),
    });
    expect(store.read(source.ticket).signal).toBe(held.signal);
    vi.advanceTimersByTime(30_001); // Original expiry must not abort a renewed active transfer.
    expect(held.signal.aborted).toBe(false);
    expect(retired).not.toHaveBeenCalled();
    vi.advanceTimersByTime(79_999);
    expect(held.signal.aborted).toBe(true);
    expect(retired).toHaveBeenCalledOnce();
    expect(() => store.renew(source.ticket, "owner", Date.now() + 120_000)).toThrow("expired");
    const released = store.issue("other", "owner", Date.now() + 120_000);
    store.release(released.ticket, "owner");
    expect(() => store.renew(released.ticket, "owner", Date.now() + 120_000)).toThrow("expired");
    const revoked = store.issue("other", "owner", Date.now() + 120_000);
    store.revokeSession("owner");
    expect(() => store.renew(revoked.ticket, "owner", Date.now() + 120_000)).toThrow("expired");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("a held stream survives admission expiry while new reads and renews are refused", () => {
    vi.useFakeTimers();
    const store = new PlaybackGrants<string>();
    const hard = Date.now() + 3600_000;
    const source = store.issue("file", "owner", hard);
    const held = store.read(source.ticket);
    const releaseHold = store.hold(source.ticket);
    vi.advanceTimersByTime(PLAYBACK_GRANT_TTL_MS + 1);
    expect(held.signal.aborted).toBe(false); // transfer keeps streaming
    expect(() => store.read(source.ticket)).toThrow("expired"); // admission closed
    expect(() => store.renew(source.ticket, "owner", hard)).toThrow("expired");
    releaseHold();
    releaseHold(); // idempotent
    expect(held.signal.aborted).toBe(true);
    expect(() => store.read(source.ticket)).toThrow("expired");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("retires a held stream at the hard session-authority expiry", () => {
    vi.useFakeTimers();
    const store = new PlaybackGrants<string>();
    const hard = Date.now() + PLAYBACK_GRANT_TTL_MS + 30_000;
    const source = store.issue("file", "owner", hard);
    const held = store.read(source.ticket);
    store.hold(source.ticket);
    vi.advanceTimersByTime(PLAYBACK_GRANT_TTL_MS + 1);
    expect(held.signal.aborted).toBe(false);
    vi.advanceTimersByTime(30_000);
    expect(held.signal.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("still aborts held streams on explicit release, session revoke, and clear", () => {
    vi.useFakeTimers();
    const hard = Date.now() + 3600_000;
    for (const stop of ["release", "revoke", "clear"] as const) {
      const store = new PlaybackGrants<string>();
      const source = store.issue("file", "owner", hard);
      const held = store.read(source.ticket);
      store.hold(source.ticket);
      vi.advanceTimersByTime(PLAYBACK_GRANT_TTL_MS + 1);
      expect(held.signal.aborted).toBe(false);
      if (stop === "release") store.release(source.ticket, "owner");
      if (stop === "revoke") store.revokeSession("owner");
      if (stop === "clear") store.clear();
      expect(held.signal.aborted).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    }
  });

  it("issue/prune never kills a held stream and holds still count in caps", () => {
    vi.useFakeTimers();
    const store = new PlaybackGrants<string>();
    const source = store.issue("file", "owner", Date.now() + 3600_000);
    const held = store.read(source.ticket);
    store.hold(source.ticket);
    vi.advanceTimersByTime(PLAYBACK_GRANT_TTL_MS + 1);
    const other = store.issue("file", "other", Date.now() + 3600_000); // triggers prune
    expect(held.signal.aborted).toBe(false);
    expect(other.ticket).not.toBe(source.ticket);
    for (let index = 0; index < 31; index++) store.issue("file", "owner", Date.now() + 3600_000);
    expect(() => store.issue("overflow", "owner", Date.now() + 3600_000)).toThrow("Too many");
    store.clear();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("caps a grant at its session expiry and refuses per-session overflow without evicting live playback", () => {
    vi.useFakeTimers();
    const store = new PlaybackGrants<string>();
    const short = store.issue("one", "short", Date.now() + 2000);
    const held = store.read(short.ticket);
    vi.advanceTimersByTime(2000);
    expect(held.signal.aborted).toBe(true);
    for (let index = 0; index < 32; index++)
      store.issue("file", "same-session", Date.now() + 3600_000);
    expect(() => store.issue("overflow", "same-session", Date.now() + 3600_000)).toThrow(
      "Too many",
    );
    store.clear();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("a release whose environment predicate misses keeps the grant readable until the matching release", () => {
    const store = new PlaybackGrants<{ environmentId: string }>();
    try {
      const source = store.issue({ environmentId: "env-one" }, "owner", Date.now() + 3600_000);
      const held = store.read(source.ticket);
      store.release(source.ticket, "owner", (value) => value.environmentId === "env-two");
      expect(store.read(source.ticket).value).toEqual({ environmentId: "env-one" });
      expect(held.signal.aborted).toBe(false);
      store.release(source.ticket, "owner", (value) => value.environmentId === "env-one");
      expect(held.signal.aborted).toBe(true);
      expect(() => store.read(source.ticket)).toThrow("expired");
    } finally {
      store.clear();
    }
  });
});
