import { afterEach, describe, expect, it, vi } from "vitest";
import { PlaybackGrants } from "./playbackGrants";
import { PLAYBACK_GRANT_TTL_MS, TestPlaybackAuthority } from "./playbackGrants.testFixtures";

function store<T>() {
  return new PlaybackGrants<T>(new TestPlaybackAuthority());
}

afterEach(() => vi.useRealTimers());
describe("playback grants", () => {
  it("supports repeat requests until release, expiry or session revocation, with no bearer retention", async () => {
    vi.useFakeTimers();
    const grants = store<{ file: string }>();
    const first = await grants.issue({ file: "one" }, "session-one", Date.now() + 3600_000);
    const other = await grants.issue({ file: "two" }, "session-two", Date.now() + 3600_000);
    expect(first.ticket).toMatch(/^pc_media_[\w-]{43}$/u);
    const held = await grants.read(first.ticket);
    expect((await grants.read(first.ticket)).value).toEqual({ file: "one" });
    grants.release(first.ticket, "session-two");
    expect(held.signal.aborted).toBe(false);
    grants.revokeSession("session-one");
    expect(held.signal.aborted).toBe(true);
    await expect(grants.read(first.ticket)).rejects.toThrow("expired");
    const secondHeld = await grants.read(other.ticket);
    vi.advanceTimersByTime(PLAYBACK_GRANT_TTL_MS);
    expect(secondHeld.signal.aborted).toBe(true);
    await expect(grants.read(other.ticket)).rejects.toThrow("expired");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("extends only a live owning ticket, retains the stream signal and aborts naturally at the renewed bounded expiry", async () => {
    vi.useFakeTimers();
    const grants = store<string>();
    const retired = vi.fn<() => void>();
    const limit = Date.now() + 200_000;
    const source = await grants.issue("file", "owner", limit, retired);
    const held = await grants.read(source.ticket);
    vi.advanceTimersByTime(90_000);
    await expect(grants.renew(source.ticket, "other", limit)).rejects.toThrow("expired");
    expect(await grants.renew(source.ticket, "owner", limit)).toEqual({
      ticket: source.ticket,
      expiresAt: new Date(limit).toISOString(),
    });
    expect((await grants.read(source.ticket)).signal).toBe(held.signal);
    vi.advanceTimersByTime(30_001); // Original expiry must not abort a renewed active transfer.
    expect(held.signal.aborted).toBe(false);
    expect(retired).not.toHaveBeenCalled();
    vi.advanceTimersByTime(79_999);
    expect(held.signal.aborted).toBe(true);
    expect(retired).toHaveBeenCalledOnce();
    await expect(grants.renew(source.ticket, "owner", Date.now() + 120_000)).rejects.toThrow(
      "expired",
    );
    const released = await grants.issue("other", "owner", Date.now() + 120_000);
    grants.release(released.ticket, "owner");
    await expect(grants.renew(released.ticket, "owner", Date.now() + 120_000)).rejects.toThrow(
      "expired",
    );
    const revoked = await grants.issue("other", "owner", Date.now() + 120_000);
    grants.revokeSession("owner");
    await expect(grants.renew(revoked.ticket, "owner", Date.now() + 120_000)).rejects.toThrow(
      "expired",
    );
    expect(vi.getTimerCount()).toBe(0);
  });

  it("a held stream survives admission expiry while new reads and renews are refused", async () => {
    vi.useFakeTimers();
    const grants = store<string>();
    const hard = Date.now() + 3600_000;
    const source = await grants.issue("file", "owner", hard);
    const held = await grants.read(source.ticket);
    const releaseHold = await grants.hold(source.ticket);
    vi.advanceTimersByTime(PLAYBACK_GRANT_TTL_MS + 1);
    expect(held.signal.aborted).toBe(false); // transfer keeps streaming
    await expect(grants.read(source.ticket)).rejects.toThrow("expired"); // admission closed
    await expect(grants.renew(source.ticket, "owner", hard)).rejects.toThrow("expired");
    releaseHold();
    releaseHold(); // idempotent
    expect(held.signal.aborted).toBe(true);
    await expect(grants.read(source.ticket)).rejects.toThrow("expired");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("retires a held stream at the hard session-authority expiry", async () => {
    vi.useFakeTimers();
    const grants = store<string>();
    const hard = Date.now() + PLAYBACK_GRANT_TTL_MS + 30_000;
    const source = await grants.issue("file", "owner", hard);
    const held = await grants.read(source.ticket);
    await grants.hold(source.ticket);
    vi.advanceTimersByTime(PLAYBACK_GRANT_TTL_MS + 1);
    expect(held.signal.aborted).toBe(false);
    vi.advanceTimersByTime(30_000);
    expect(held.signal.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("still aborts held streams on explicit release, session revoke, and clear", async () => {
    vi.useFakeTimers();
    const hard = Date.now() + 3600_000;
    for (const stop of ["release", "revoke", "clear"] as const) {
      const grants = store<string>();
      const source = await grants.issue("file", "owner", hard);
      const held = await grants.read(source.ticket);
      await grants.hold(source.ticket);
      vi.advanceTimersByTime(PLAYBACK_GRANT_TTL_MS + 1);
      expect(held.signal.aborted).toBe(false);
      if (stop === "release") grants.release(source.ticket, "owner");
      if (stop === "revoke") grants.revokeSession("owner");
      if (stop === "clear") grants.clear();
      expect(held.signal.aborted).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    }
  });

  it("issue/prune never kills a held stream and holds still count in caps", async () => {
    vi.useFakeTimers();
    const grants = store<string>();
    const source = await grants.issue("file", "owner", Date.now() + 3600_000);
    const held = await grants.read(source.ticket);
    await grants.hold(source.ticket);
    vi.advanceTimersByTime(PLAYBACK_GRANT_TTL_MS + 1);
    const other = await grants.issue("file", "other", Date.now() + 3600_000); // triggers prune
    expect(held.signal.aborted).toBe(false);
    expect(other.ticket).not.toBe(source.ticket);
    for (let index = 0; index < 31; index++)
      await grants.issue("file", "owner", Date.now() + 3600_000);
    await expect(grants.issue("overflow", "owner", Date.now() + 3600_000)).rejects.toThrow(
      "Too many",
    );
    grants.clear();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("caps a grant at its session expiry and refuses per-session overflow without evicting live playback", async () => {
    vi.useFakeTimers();
    const grants = store<string>();
    const short = await grants.issue("one", "short", Date.now() + 2000);
    const held = await grants.read(short.ticket);
    vi.advanceTimersByTime(2000);
    expect(held.signal.aborted).toBe(true);
    for (let index = 0; index < 32; index++)
      await grants.issue("file", "same-session", Date.now() + 3600_000);
    await expect(grants.issue("overflow", "same-session", Date.now() + 3600_000)).rejects.toThrow(
      "Too many",
    );
    grants.clear();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("a release whose environment predicate misses keeps the grant readable until the matching release", async () => {
    const grants = store<{ environmentId: string }>();
    try {
      const source = await grants.issue(
        { environmentId: "env-one" },
        "owner",
        Date.now() + 3600_000,
      );
      const held = await grants.read(source.ticket);
      grants.release(source.ticket, "owner", (value) => value.environmentId === "env-two");
      expect((await grants.read(source.ticket)).value).toEqual({ environmentId: "env-one" });
      expect(held.signal.aborted).toBe(false);
      grants.release(source.ticket, "owner", (value) => value.environmentId === "env-one");
      expect(held.signal.aborted).toBe(true);
      await expect(grants.read(source.ticket)).rejects.toThrow("expired");
    } finally {
      grants.clear();
    }
  });
});
