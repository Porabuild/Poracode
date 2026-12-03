// @vitest-environment node

import { describe, expect, it } from "vitest";
import { getStatusTone } from "./statusTone";

describe("getStatusTone", () => {
  it.each([
    {
      name: "an unopened resumable thread",
      thread: { done: false, status: "inactive" },
      tone: "inactive",
    },
    { name: "an initialized idle thread", thread: { done: false, status: "idle" }, tone: "active" },
    { name: "a launching thread", thread: { done: false, status: "launching" }, tone: "working" },
    { name: "a working thread", thread: { done: false, status: "working" }, tone: "working" },
    {
      name: "a done thread with an idle status",
      thread: { done: true, status: "idle" },
      tone: "done",
    },
    {
      name: "a done thread with a finished status",
      thread: { done: true, status: "finished" },
      tone: "done",
    },
    {
      name: "a done thread with a working status",
      thread: { done: true, status: "working" },
      tone: "done",
    },
    {
      name: "a done thread with a pending reply",
      thread: { done: true, status: "needs_reply" },
      tone: "done",
    },
    {
      name: "a done thread with an error status",
      thread: { done: true, status: "error" },
      tone: "done",
    },
    {
      name: "finished without activity options",
      thread: { done: false, status: "finished" },
      tone: "finished",
    },
    {
      name: "working with an unanswered question",
      thread: { done: false, status: "working", attention: "needs_reply" },
      tone: "attention",
    },
    {
      name: "idle with an unanswered question",
      thread: { done: false, status: "idle", attention: "needs_reply" },
      tone: "attention",
    },
    {
      name: "finished with an unanswered question",
      thread: { done: false, status: "finished", attention: "needs_reply" },
      tone: "attention",
    },
    {
      name: "error with an unanswered question",
      thread: { done: false, status: "error", attention: "needs_reply" },
      tone: "error",
    },
  ] as const)("$name", ({ thread, tone }) => {
    expect(getStatusTone(thread)).toBe(tone);
  });

  it.each([
    {
      name: "idle with live background activity",
      thread: { done: false, status: "idle" },
      options: { hasBackgroundActivity: true },
      tone: "working",
    },
    {
      name: "finished with live background activity",
      thread: { done: false, status: "finished" },
      options: { hasBackgroundActivity: true },
      tone: "working",
    },
    {
      name: "error with live background activity",
      thread: { done: false, status: "error" },
      options: { hasBackgroundActivity: true },
      tone: "error",
    },
    {
      name: "approval with live background activity",
      thread: { done: false, status: "needs_approval" },
      options: { hasBackgroundActivity: true },
      tone: "attention",
    },
    {
      name: "inactive with live background activity",
      thread: { done: false, status: "inactive" },
      options: { hasBackgroundActivity: true },
      tone: "inactive",
    },
    {
      name: "done idle with live background activity",
      thread: { done: true, status: "idle" },
      options: { hasBackgroundActivity: true },
      tone: "done",
    },
    {
      name: "idle with activity explicitly disabled",
      thread: { done: false, status: "idle" },
      options: { hasBackgroundActivity: false },
      tone: "active",
    },
    {
      name: "working waiting for background work",
      thread: { done: false, status: "working" },
      options: { hasBackgroundActivity: true, isWaitingForBackground: true },
      tone: "active",
    },
    {
      name: "idle waiting for background work",
      thread: { done: false, status: "idle" },
      options: { hasBackgroundActivity: true, isWaitingForBackground: true },
      tone: "active",
    },
    {
      name: "finished waiting for background work",
      thread: { done: false, status: "finished" },
      options: { hasBackgroundActivity: true, isWaitingForBackground: true },
      tone: "active",
    },
    {
      name: "done working waiting for background",
      thread: { done: true, status: "working" },
      options: { hasBackgroundActivity: true, isWaitingForBackground: true },
      tone: "done",
    },
    {
      name: "error waiting for background work",
      thread: { done: false, status: "error" },
      options: { hasBackgroundActivity: true, isWaitingForBackground: true },
      tone: "error",
    },
    {
      name: "needs reply waiting for background work",
      thread: { done: false, status: "needs_reply" },
      options: { hasBackgroundActivity: true, isWaitingForBackground: true },
      tone: "attention",
    },
    {
      name: "inactive waiting for background work",
      thread: { done: false, status: "inactive" },
      options: { hasBackgroundActivity: true, isWaitingForBackground: true },
      tone: "inactive",
    },
    {
      name: "idle with background work, no wait",
      thread: { done: false, status: "idle" },
      options: { hasBackgroundActivity: true },
      tone: "working",
    },
  ] as const)("$name", ({ thread, tone, options }) => {
    expect(getStatusTone(thread, options)).toBe(tone);
  });
});
