import { describe, expect, it } from "vitest";
import type { KeepAwakeCondition } from "@/shared/settings";
import {
  shouldPreventScreenLock,
  shouldPreventSystemSleep,
  type KeepAwakeActivity,
} from "./sleepPolicy";

const idle: KeepAwakeActivity = { workingThreadCount: 0, computerUseActive: false };
const working: KeepAwakeActivity = { workingThreadCount: 2, computerUseActive: false };
const computerUse: KeepAwakeActivity = { workingThreadCount: 0, computerUseActive: true };

function policy(conditions: KeepAwakeCondition[], remoteAccessEnabled: boolean) {
  return {
    sleep: { preventSleepWhen: conditions, preventScreenLockWhen: [], remoteAccessEnabled },
    lock: { preventSleepWhen: [], preventScreenLockWhen: conditions, remoteAccessEnabled },
  };
}

describe.each([
  ["shouldPreventSystemSleep", shouldPreventSystemSleep, "sleep"],
  ["shouldPreventScreenLock", shouldPreventScreenLock, "lock"],
] as const)("%s", (_name, evaluate, key) => {
  it.each<[string, KeepAwakeCondition[], boolean, KeepAwakeActivity, boolean]>([
    ["no conditions while idle", [], true, idle, false],
    ["no conditions while a thread works", [], true, working, false],
    ["no conditions during computer use", [], true, computerUse, false],
    ["always while idle with remote access off", ["always"], false, idle, true],
    ["always while a thread works with remote access on", ["always"], true, working, true],
    ["working condition while idle", ["working"], false, idle, false],
    ["working condition while a thread works", ["working"], false, working, true],
    ["working condition while idle with remote access on", ["working"], true, idle, false],
    ["computer-use condition while idle", ["computer-use"], false, idle, false],
    ["computer-use condition while a thread works", ["computer-use"], false, working, false],
    ["computer-use condition during computer use", ["computer-use"], false, computerUse, true],
    ["remote-access condition with remote access off", ["remote-access"], false, working, false],
    ["remote-access condition with remote access on", ["remote-access"], true, idle, true],
    [
      "working or remote access with neither active",
      ["working", "remote-access"],
      false,
      idle,
      false,
    ],
    [
      "working or remote access with a working thread",
      ["working", "remote-access"],
      false,
      working,
      true,
    ],
    [
      "working or remote access with remote access on",
      ["working", "remote-access"],
      true,
      idle,
      true,
    ],
  ])("%s", (_label, conditions, remoteAccessEnabled, activity, expected) => {
    expect(evaluate(policy(conditions, remoteAccessEnabled)[key], activity)).toBe(expected);
  });

  it.each([
    ["working thread with independent channel settings", working, { sleep: true, lock: false }],
    [
      "active computer use with independent channel settings",
      computerUse,
      { sleep: false, lock: true },
    ],
  ] as const)("%s", (_label, activity, expected) => {
    const settings = {
      preventSleepWhen: ["working"] as KeepAwakeCondition[],
      preventScreenLockWhen: ["computer-use"] as KeepAwakeCondition[],
      remoteAccessEnabled: false,
    };
    expect(evaluate(settings, activity)).toBe(expected[key]);
  });
});
