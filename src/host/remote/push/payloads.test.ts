import { describe, expect, it } from "vitest";
import {
  IOS_ALERT_BODY_LOC_KEYS,
  IOS_ALERT_TITLE_LOC_KEY,
  assertIOSPushPayload,
  buildAlertPayload,
  buildContentState,
  buildLiveActivityPayload,
  type ActiveThreadSnapshot,
  type IOSLocalizedAlertContent,
} from "./payloads";

const localized = (
  locKey: IOSLocalizedAlertContent["loc-key"] = IOS_ALERT_BODY_LOC_KEYS.finished,
): IOSLocalizedAlertContent => ({
  "title-loc-key": IOS_ALERT_TITLE_LOC_KEY,
  "loc-key": locKey,
});

const thread = (
  threadId: string,
  lastActiveAt: number,
  status: ActiveThreadSnapshot["status"] = "working",
): ActiveThreadSnapshot => ({
  threadId,
  title: `Title ${threadId}`,
  project: `Project ${threadId}`,
  status,
  startedAt: lastActiveAt - 60_000,
  lastActiveAt,
});

const routing = {
  version: 1 as const,
  clientConnectionId: "11111111-1111-4111-8111-111111111111",
  desktopId: "desk-1",
  threadId: "thread-1",
};

const liveContentState = {
  runningCount: 1,
  threads: [
    {
      threadId: "thread-1",
      title: "A conversation",
      project: "",
      status: "working",
      startedAt: 500_000,
    },
  ],
};

describe("buildAlertPayload", () => {
  it("emits only the closed Apple localization dictionary", () => {
    expect(buildAlertPayload(localized())).toEqual({
      aps: {
        alert: {
          "title-loc-key": "push.alert.title",
          "loc-key": "push.alert.finished",
        },
        sound: "default",
      },
    });
  });

  it("omits sound when the caller disables it", () => {
    expect(buildAlertPayload(localized(), undefined, false)).toEqual({
      aps: {
        alert: {
          "title-loc-key": "push.alert.title",
          "loc-key": "push.alert.finished",
        },
      },
    });
  });

  it.each([
    {
      name: "private path alert: refused",
      alert: { title: "sk-live-secret /Users/alice/.ssh/id_rsa", body: "Finished" },
    },
    {
      name: "refuses an unknown localization key",
      alert: { "title-loc-key": IOS_ALERT_TITLE_LOC_KEY, "loc-key": "push.alert.unknown" },
    },
    {
      name: "refuses localization arguments",
      alert: { ...localized(), "loc-args": ["secret-token"] },
    },
    { name: "extra literal title: refused", alert: { ...localized(), title: "A conversation" } },
  ])("$name", ({ alert }) => {
    expect(() => buildAlertPayload(alert as unknown as IOSLocalizedAlertContent)).toThrow(
      /Invalid iOS APNs localized alert/,
    );
  });
});

describe("buildLiveActivityPayload", () => {
  it("refuses invalid alerts on ActivityKit start, update, and end", () => {
    for (const event of ["start", "update", "end"] as const) {
      const input = {
        event,
        contentState: { runningCount: 0, threads: [] },
        now: 1_000_000,
        ...(event === "start"
          ? { attributes: { desktopId: "desktop", desktopName: "Poracode" } }
          : {}),
        alert: { "title-loc-key": IOS_ALERT_TITLE_LOC_KEY, "loc-key": "hostile" },
      };
      expect(() =>
        buildLiveActivityPayload(input as Parameters<typeof buildLiveActivityPayload>[0]),
      ).toThrow(/Invalid iOS APNs localized alert/);
    }
  });

  it("accepts guarded alerts on ActivityKit start, update, and end", () => {
    for (const event of ["start", "update", "end"] as const) {
      const payload = buildLiveActivityPayload({
        event,
        contentState: { runningCount: 0, threads: [] },
        now: 1_000_000,
        ...(event === "start"
          ? { attributes: { desktopId: "desktop", desktopName: "Poracode" } }
          : {}),
        alert: localized(IOS_ALERT_BODY_LOC_KEYS.needsApproval),
      } as Parameters<typeof buildLiveActivityPayload>[0]);
      expect(payload.aps.alert).toEqual(localized(IOS_ALERT_BODY_LOC_KEYS.needsApproval));
      expect(() => assertIOSPushPayload(payload, "liveactivity")).not.toThrow();
    }
  });

  it("start emits the full ActivityKit payload with attributes and routing", () => {
    expect(
      buildLiveActivityPayload({
        event: "start",
        contentState: liveContentState,
        now: 1_000_000,
        attributes: { desktopId: "desk-1", desktopName: "My Mac" },
        alert: localized(IOS_ALERT_BODY_LOC_KEYS.running),
        routing,
      }),
    ).toEqual({
      aps: {
        timestamp: 1_000,
        event: "start",
        "content-state": liveContentState,
        "stale-date": 1_600,
        "attributes-type": "DesktopSessionAttributes",
        attributes: { desktopId: "desk-1", desktopName: "My Mac" },
        alert: { "title-loc-key": "push.alert.title", "loc-key": "push.alert.running" },
      },
      poracode: routing,
    });
  });

  it("update omits attributes, alert, and dismissal date", () => {
    expect(
      buildLiveActivityPayload({
        event: "update",
        contentState: liveContentState,
        now: 1_000_000,
        attributes: { desktopId: "desk-1", desktopName: "My Mac" },
        dismissalDate: 2_000_000,
        routing,
      }),
    ).toEqual({
      aps: {
        timestamp: 1_000,
        event: "update",
        "content-state": liveContentState,
        "stale-date": 1_600,
      },
      poracode: routing,
    });
  });

  it("end stamps the caller's dismissal date", () => {
    expect(
      buildLiveActivityPayload({
        event: "end",
        contentState: { runningCount: 0, threads: [] },
        now: 1_000_000,
        dismissalDate: 1_500_000,
        attributes: { desktopId: "desk-1", desktopName: "My Mac" },
        alert: localized(IOS_ALERT_BODY_LOC_KEYS.finished),
      }),
    ).toEqual({
      aps: {
        timestamp: 1_000,
        event: "end",
        "content-state": { runningCount: 0, threads: [] },
        "stale-date": 1_600,
        "dismissal-date": 1_500,
        alert: { "title-loc-key": "push.alert.title", "loc-key": "push.alert.finished" },
      },
    });
  });

  it("end defaults the dismissal date to fifteen minutes ahead", () => {
    const payload = buildLiveActivityPayload({
      event: "end",
      contentState: { runningCount: 0, threads: [] },
      now: 1_000_000,
    });
    expect(payload.aps["dismissal-date"]).toBe(1_900);
  });
});

describe("assertIOSPushPayload", () => {
  it("requires localized alerts on ordinary pushes and ActivityKit starts", () => {
    expect(() => assertIOSPushPayload({ aps: { alert: "Finished" } }, "alert")).toThrow(
      /Invalid iOS APNs localized alert/,
    );
    expect(() =>
      assertIOSPushPayload(
        { aps: { event: "start", alert: { title: "x", body: "y" } } },
        "liveactivity",
      ),
    ).toThrow(/Invalid iOS APNs localized alert/);
    expect(() => assertIOSPushPayload({ aps: { event: "start" } }, "liveactivity")).toThrow(
      /Invalid iOS APNs localized alert/,
    );
  });

  it.each([
    { name: "a non-object payload", payload: "Finished" },
    {
      name: "a payload without an aps dictionary",
      payload: { alert: localized() },
    },
    { name: "an aps value that is not an object", payload: { aps: "alert" } },
  ])("rejects $name", ({ payload }) => {
    expect(() => assertIOSPushPayload(payload, "alert")).toThrow(/Invalid iOS APNs payload/);
  });

  it("rejects a non-localized alert on ActivityKit update and end", () => {
    for (const event of ["update", "end"] as const) {
      expect(() =>
        assertIOSPushPayload({ aps: { event, alert: "Finished" } }, "liveactivity"),
      ).toThrow(/Invalid iOS APNs localized alert/);
    }
  });
});

describe("buildContentState", () => {
  it("redacts titles and projects when redaction is on", () => {
    expect(
      buildContentState([thread("t1", 200_000), thread("t2", 100_000, "finished")], true),
    ).toEqual({
      runningCount: 2,
      threads: [
        {
          threadId: "t1",
          title: "A conversation",
          project: "",
          status: "working",
          startedAt: 140_000,
        },
        {
          threadId: "t2",
          title: "A conversation",
          project: "",
          status: "finished",
          startedAt: 40_000,
        },
      ],
    });
  });

  it("keeps the three most recently active threads and counts all of them", () => {
    expect(
      buildContentState(
        [
          thread("alpha", 100_000),
          thread("delta", 500_000),
          thread("bravo", 300_000, "needs_approval"),
          thread("charlie", 400_000),
        ],
        false,
      ),
    ).toEqual({
      runningCount: 4,
      threads: [
        {
          threadId: "delta",
          title: "Title delta",
          project: "Project delta",
          status: "working",
          startedAt: 440_000,
        },
        {
          threadId: "charlie",
          title: "Title charlie",
          project: "Project charlie",
          status: "working",
          startedAt: 340_000,
        },
        {
          threadId: "bravo",
          title: "Title bravo",
          project: "Project bravo",
          status: "needs_approval",
          startedAt: 240_000,
        },
      ],
    });
  });

  it("returns an empty state when no threads are active", () => {
    expect(buildContentState([], false)).toEqual({ runningCount: 0, threads: [] });
  });
});
